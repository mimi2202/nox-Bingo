import { Router, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { parseWebhookEvent, createVerifyAppKeyWithHub, type VerifyAppKey } from '@farcaster/miniapp-node';

/**
 * Farcaster Mini App notifications.
 *
 * When a player adds NoxBingo in a Farcaster client and turns
 * notifications on, the client POSTs a signed event to our webhook with a
 * token and a URL to send notifications to. We check the signature (the
 * signing key must belong to that Farcaster account, looked up on a
 * Farcaster hub), store the token, and drop it when the player removes the
 * app or turns notifications off. The admin can then send an announcement
 * to everyone who opted in.
 *
 * Farcaster's limits: title up to 32 characters, body up to 128, at most
 * 100 tokens per request, and each player gets at most one notification
 * every 30 seconds and 100 a day.
 */

export const TITLE_MAX = 32;
export const BODY_MAX = 128;
const TOKENS_PER_REQUEST = 100;

export interface TokenRow {
  fid: number;
  app_fid: number;
  url: string;
  token: string;
}

export interface TokenStore {
  save(row: TokenRow): Promise<void>;
  remove(fid: number, appFid: number): Promise<void>;
  removeTokens(tokens: string[]): Promise<void>;
  listEnabled(): Promise<TokenRow[]>;
}

export function createSupabaseTokenStore(): TokenStore | null {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  const supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const table = () => supabase.from('miniapp_notification_tokens');
  const check = (error: { message: string } | null) => {
    if (error) throw new Error('miniapp_notification_tokens: ' + error.message + ' (is the migration applied?)');
  };
  return {
    async save(row) {
      const { error } = await table().upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: 'fid,app_fid' });
      check(error);
    },
    async remove(fid, appFid) {
      const { error } = await table().delete().eq('fid', fid).eq('app_fid', appFid);
      check(error);
    },
    async removeTokens(tokens) {
      if (tokens.length === 0) return;
      const { error } = await table().delete().in('token', tokens);
      check(error);
    },
    async listEnabled() {
      const rows: TokenRow[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await table().select('fid, app_fid, url, token').range(from, from + 999);
        check(error);
        rows.push(...((data ?? []) as TokenRow[]));
        if (!data || data.length < 1000) break;
      }
      return rows;
    },
  };
}

/**
 * How webhook signatures are checked against the Farcaster account:
 * NEYNAR_API_KEY (free Neynar key) or FARCASTER_HUB_URL (any hub's HTTP
 * API). With neither set, the webhook refuses events rather than trust
 * them unchecked.
 */
export function appKeyVerifierFromEnv(): VerifyAppKey | null {
  const neynarKey = process.env.NEYNAR_API_KEY;
  if (neynarKey) return createVerifyAppKeyWithHub('https://hub-api.neynar.com', { headers: { 'x-api-key': neynarKey } });
  const hub = process.env.FARCASTER_HUB_URL;
  if (hub) return createVerifyAppKeyWithHub(hub);
  return null;
}

export async function handleWebhookEvent(body: unknown, store: TokenStore, verify: VerifyAppKey): Promise<{ status: number; message: string }> {
  let parsed;
  try {
    parsed = await parseWebhookEvent(body, verify);
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name.includes('InvalidDataError') || name.includes('InvalidEventDataError')) return { status: 400, message: 'Invalid event' };
    if (name.includes('InvalidAppKeyError')) return { status: 401, message: 'Invalid signature' };
    // Hub unreachable or similar: ask Farcaster to retry later.
    console.error('[notify] webhook verification failed:', err);
    return { status: 500, message: 'Could not verify event' };
  }
  const { fid, appFid, event } = parsed;
  switch (event.event) {
    case 'miniapp_added':
    case 'notifications_enabled': {
      const details = event.notificationDetails;
      if (details) await store.save({ fid, app_fid: appFid, url: details.url, token: details.token });
      break;
    }
    case 'miniapp_removed':
    case 'notifications_disabled':
      await store.remove(fid, appFid);
      break;
  }
  return { status: 200, message: 'ok' };
}

export interface SendResult {
  subscribers: number;
  sent: number;
  rateLimited: number;
  invalidRemoved: number;
  failedRequests: number;
}

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export async function sendToAll(
  store: TokenStore,
  msg: { title: string; body: string; targetUrl: string; notificationId?: string },
  fetchFn: FetchFn = fetch as unknown as FetchFn
): Promise<SendResult> {
  const rows = await store.listEnabled();
  const notificationId = msg.notificationId ?? randomUUID();
  const byUrl = new Map<string, string[]>();
  for (const r of rows) byUrl.set(r.url, [...(byUrl.get(r.url) ?? []), r.token]);

  const result: SendResult = { subscribers: rows.length, sent: 0, rateLimited: 0, invalidRemoved: 0, failedRequests: 0 };
  const invalid: string[] = [];
  for (const [url, tokens] of byUrl) {
    for (let i = 0; i < tokens.length; i += TOKENS_PER_REQUEST) {
      const batch = tokens.slice(i, i + TOKENS_PER_REQUEST);
      try {
        const res = await fetchFn(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ notificationId, title: msg.title, body: msg.body, targetUrl: msg.targetUrl, tokens: batch }),
        });
        if (!res.ok) {
          result.failedRequests++;
          console.error('[notify] send failed with status', res.status);
          continue;
        }
        const data = (await res.json()) as { result?: { successfulTokens?: string[]; invalidTokens?: string[]; rateLimitedTokens?: string[] } };
        result.sent += data.result?.successfulTokens?.length ?? 0;
        result.rateLimited += data.result?.rateLimitedTokens?.length ?? 0;
        invalid.push(...(data.result?.invalidTokens ?? []));
      } catch (err) {
        result.failedRequests++;
        console.error('[notify] send threw:', err);
      }
    }
  }
  if (invalid.length) {
    await store.removeTokens(invalid);
    result.invalidRemoved = invalid.length;
  }
  return result;
}

/** Same-domain link a notification opens: the manifest's domain plus a path on it. */
export function targetUrlFor(path: unknown): string | null {
  const origin = (process.env.MINIAPP_ORIGIN || 'https://www.noxbingo.io').replace(/\/$/, '');
  const p = typeof path === 'string' && path.trim() ? path.trim() : '/miniapp';
  if (!p.startsWith('/') || p.startsWith('//') || p.length > 200) return null;
  return origin + p;
}

export function createWebhookRouter(store: TokenStore | null, verify: VerifyAppKey | null): Router {
  const router = Router();
  router.post('/', async (req: Request, res: Response) => {
    if (!store || !verify) {
      console.error('[notify] webhook event refused: set NEYNAR_API_KEY (or FARCASTER_HUB_URL) and Supabase to enable notifications.');
      res.status(503).json({ error: 'Notifications are not set up' });
      return;
    }
    try {
      const { status, message } = await handleWebhookEvent(req.body, store, verify);
      res.status(status).json({ message });
    } catch (err) {
      console.error('[notify] webhook failed:', err);
      res.status(500).json({ error: 'Webhook failed' });
    }
  });
  return router;
}

export function createNotificationAdminRouter(store: TokenStore | null, verify: VerifyAppKey | null): Router {
  const router = Router();
  router.get('/', async (_req: Request, res: Response) => {
    if (!store) {
      res.json({ ready: false, subscribers: null, reason: 'Supabase is not configured on the server.' });
      return;
    }
    try {
      const rows = await store.listEnabled();
      res.json({ ready: !!verify, subscribers: rows.length, reason: verify ? null : 'Set NEYNAR_API_KEY on the server so players can subscribe.' });
    } catch (err) {
      res.json({ ready: false, subscribers: null, reason: err instanceof Error ? err.message : 'Could not load subscribers' });
    }
  });
  router.post('/send', async (req: Request, res: Response) => {
    if (!store) {
      res.status(503).json({ error: 'Supabase is not configured on the server.' });
      return;
    }
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    if (!title || title.length > TITLE_MAX) {
      res.status(400).json({ error: `Title must be 1–${TITLE_MAX} characters.` });
      return;
    }
    if (!body || body.length > BODY_MAX) {
      res.status(400).json({ error: `Message must be 1–${BODY_MAX} characters.` });
      return;
    }
    const targetUrl = targetUrlFor(req.body?.path);
    if (!targetUrl) {
      res.status(400).json({ error: 'Link must be a path on the site, like /miniapp.' });
      return;
    }
    try {
      res.json(await sendToAll(store, { title, body, targetUrl }));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Send failed' });
    }
  });
  return router;
}
