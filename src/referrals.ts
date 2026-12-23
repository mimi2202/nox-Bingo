/**
 * Referral invites. Every signed-in player has an invite link
 * (https://www.noxbingo.io/?ref=CODE). A friend who opens it, signs up and
 * then pays for a game counts; each such friend earns the player
 * `referralRewardNox` NOX points and `referralRewardFreeGames` free 1-card
 * games (normal paid odds, real prizes), for their first
 * `referralMaxRewarded` friends. The atomic steps are Postgres functions,
 * see supabase/migrations/20261223000000_referrals.sql and
 * 20261224000000_referral_reward_each.sql.
 */
import { randomInt } from 'crypto';
import { Router, Request, Response } from 'express';
import { createClient } from '@supabase/supabase-js';
import { GameConfig } from './types';

/** Calls one of the referral database functions. */
export type ReferralRpc = <T>(fn: string, params: Record<string, unknown>) => Promise<T>;

export function supabaseReferralRpc(): ReferralRpc | null {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  const supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return async <T>(fn: string, params: Record<string, unknown>) => {
    const { data, error } = await supabase.rpc(fn, params);
    if (error) throw new Error(fn + ': ' + error.message);
    return data as T;
  };
}

// A friend's account must be this new when they use an invite link, so
// existing players can't be "referred" after the fact.
const MAX_ACCOUNT_AGE_HOURS = 7 * 24;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const REFERRAL_CODE_RE = /^[A-Za-z0-9]{6,16}$/;

function newCode(): string {
  let code = '';
  for (let i = 0; i < 8; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

export interface ReferralSummary {
  invited: number;
  qualified: number;
  rewardsGranted: number;
  noxTotal: number;
  freeGames: number;
}

export interface Referrals {
  codeFor(userId: string): Promise<string>;
  claim(userId: string, code: string): Promise<string>;
  /** After a real payment by userId. Never throws. */
  qualify(userId: string): Promise<void>;
  takeNox(userId: string): Promise<number>;
  useFreeGame(userId: string): Promise<boolean>;
  refundFreeGame(userId: string): Promise<void>;
  summary(userId: string): Promise<ReferralSummary>;
  stats(): Promise<unknown>;
}

export function createReferrals(rpc: ReferralRpc, config: () => GameConfig): Referrals {
  return {
    async codeFor(userId) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = await rpc<string | null>('referral_code_for', { p_user: userId, p_candidate: newCode() });
        if (code) return code;
      }
      throw new Error('could not create an invite code');
    },
    claim: (userId, code) =>
      rpc<string>('claim_referral', { p_referred: userId, p_code: code.toUpperCase(), p_max_account_age_hours: MAX_ACCOUNT_AGE_HOURS }),
    async qualify(userId) {
      const c = config();
      if (!c.referralEnabled) return;
      try {
        const result = await rpc<{ referrer: string | null; rounds: number }>('qualify_referral_each', {
          p_referred: userId,
          p_nox: c.referralRewardNox,
          p_free_games: c.referralRewardFreeGames,
          p_max_rewarded: c.referralMaxRewarded,
        });
        if (result?.rounds > 0) console.log('[referral] reward granted to a referrer (' + result.rounds + ' round(s))');
      } catch (err) {
        console.error('[referral] qualify failed:', err instanceof Error ? err.message : err);
      }
    },
    takeNox: userId => rpc<number>('take_referral_nox', { p_user: userId }).then(n => Number(n) || 0),
    useFreeGame: userId => rpc<boolean>('use_referral_free_game', { p_user: userId }).then(Boolean),
    async refundFreeGame(userId) {
      await rpc('refund_referral_free_game', { p_user: userId });
    },
    async summary(userId) {
      const s = await rpc<Partial<ReferralSummary>>('referral_summary', { p_user: userId });
      return {
        invited: Number(s?.invited) || 0,
        qualified: Number(s?.qualified) || 0,
        rewardsGranted: Number(s?.rewardsGranted) || 0,
        noxTotal: Number(s?.noxTotal) || 0,
        freeGames: Number(s?.freeGames) || 0,
      };
    },
    stats: () => rpc('referral_stats', {}),
  };
}

const CLAIM_MESSAGES: Record<string, string> = {
  ok: 'Invite accepted.',
  unknown_code: 'That invite link is not valid.',
  self: "You can't use your own invite link.",
  already_referred: 'You have already joined through an invite.',
  too_old: 'Invite links only work for new accounts.',
};

/**
 * GET  /referrals/me     the player's link, progress, free games, and any
 *                        NOX earned since the last visit (handed over once)
 * POST /referrals/claim  { code }: the new account joined through this code
 */
export function createReferralRouter(
  referrals: Referrals,
  config: () => GameConfig,
  userIdFromToken: (token: string) => Promise<string | null>
): Router {
  const router = Router();

  async function authenticatedUser(req: Request): Promise<string | null> {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return null;
    const token = header.slice(7);
    if (token.length < 20 || token.length > 4096) return null;
    return userIdFromToken(token);
  }

  router.get('/me', async (req: Request, res: Response) => {
    const userId = await authenticatedUser(req);
    if (!userId) {
      res.status(401).json({ error: 'Sign in to see your invite link.' });
      return;
    }
    const c = config();
    try {
      const [code, summary, noxCredit] = await Promise.all([
        referrals.codeFor(userId),
        referrals.summary(userId),
        referrals.takeNox(userId),
      ]);
      res.json({
        enabled: c.referralEnabled,
        code,
        maxRewarded: c.referralMaxRewarded,
        rewardNox: c.referralRewardNox,
        rewardFreeGames: c.referralRewardFreeGames,
        ...summary,
        noxCredit,
      });
    } catch (err) {
      console.error('[referral] /me failed:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Could not load your invites right now.' });
    }
  });

  router.post('/claim', async (req: Request, res: Response) => {
    const userId = await authenticatedUser(req);
    if (!userId) {
      res.status(401).json({ error: 'Sign in first.' });
      return;
    }
    if (!config().referralEnabled) {
      res.status(400).json({ result: 'disabled', message: 'Invites are turned off right now.' });
      return;
    }
    const code = (req.body as { code?: unknown } | undefined)?.code;
    if (typeof code !== 'string' || !REFERRAL_CODE_RE.test(code)) {
      res.status(400).json({ result: 'unknown_code', message: CLAIM_MESSAGES.unknown_code });
      return;
    }
    try {
      const result = await referrals.claim(userId, code);
      res.status(result === 'ok' ? 200 : 400).json({ result, message: CLAIM_MESSAGES[result] ?? 'Could not use that invite.' });
    } catch (err) {
      console.error('[referral] claim failed:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Could not use that invite right now.' });
    }
  });

  return router;
}
