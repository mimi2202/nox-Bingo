import './setupEnv';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519';
import { handleWebhookEvent, sendToAll, targetUrlFor, TokenRow, TokenStore } from '../src/miniappNotifications';

function memoryStore(rows: TokenRow[] = []): TokenStore & { rows: TokenRow[] } {
  const s = {
    rows,
    async save(r: TokenRow) { s.rows = s.rows.filter(x => !(x.fid === r.fid && x.app_fid === r.app_fid)); s.rows.push(r); },
    async remove(fid: number, appFid: number) { s.rows = s.rows.filter(x => !(x.fid === fid && x.app_fid === appFid)); },
    async removeTokens(tokens: string[]) { s.rows = s.rows.filter(x => !tokens.includes(x.token)); },
    async listEnabled() { return s.rows; },
  };
  return s;
}

const b64url = (v: string | Uint8Array) => Buffer.from(v).toString('base64url');
const priv = ed25519.utils.randomPrivateKey();
const pubHex = '0x' + Buffer.from(ed25519.getPublicKey(priv)).toString('hex');

// A signed event as a Farcaster client sends it (JSON Farcaster Signature).
function signedEvent(fid: number, event: object, key = priv) {
  const header = b64url(JSON.stringify({ fid, type: 'app_key', key: '0x' + Buffer.from(ed25519.getPublicKey(key)).toString('hex') }));
  const payload = b64url(JSON.stringify(event));
  const signature = b64url(ed25519.sign(Buffer.from(header + '.' + payload), key));
  return { header, payload, signature };
}
const trustKey = async (_fid: number, key: string) => (key.toLowerCase() === pubHex ? { valid: true as const, appFid: 9152 } : { valid: false as const });

describe('Farcaster webhook', () => {
  it('saves the token when a player adds the app with notifications on', async () => {
    const store = memoryStore();
    const res = await handleWebhookEvent(signedEvent(42, { event: 'miniapp_added', notificationDetails: { url: 'https://api.farcaster.xyz/v1/frame-notifications', token: 'tok-42' } }), store, trustKey);
    assert.equal(res.status, 200);
    assert.deepEqual(store.rows, [{ fid: 42, app_fid: 9152, url: 'https://api.farcaster.xyz/v1/frame-notifications', token: 'tok-42' }]);
  });

  it('deletes the token when notifications are turned off or the app is removed', async () => {
    const store = memoryStore([{ fid: 42, app_fid: 9152, url: 'u', token: 't' }, { fid: 7, app_fid: 9152, url: 'u', token: 't7' }]);
    await handleWebhookEvent(signedEvent(42, { event: 'notifications_disabled' }), store, trustKey);
    assert.deepEqual(store.rows.map(r => r.fid), [7]);
    await handleWebhookEvent(signedEvent(7, { event: 'miniapp_removed' }), store, trustKey);
    assert.equal(store.rows.length, 0);
  });

  it('refuses an event signed by a key that does not belong to the account', async () => {
    const store = memoryStore();
    const other = ed25519.utils.randomPrivateKey();
    const res = await handleWebhookEvent(signedEvent(42, { event: 'notifications_enabled', notificationDetails: { url: 'u', token: 'evil' } }, other), store, trustKey);
    assert.equal(res.status, 401);
    assert.equal(store.rows.length, 0);
  });

  it('refuses a tampered payload', async () => {
    const store = memoryStore();
    const ev = signedEvent(42, { event: 'miniapp_removed' });
    ev.payload = b64url(JSON.stringify({ event: 'notifications_enabled', notificationDetails: { url: 'u', token: 'x' } }));
    const res = await handleWebhookEvent(ev, store, trustKey);
    assert.notEqual(res.status, 200);
    assert.equal(store.rows.length, 0);
  });
});

describe('sending notifications', () => {
  it('batches by URL, counts results and drops invalid tokens', async () => {
    const rows: TokenRow[] = Array.from({ length: 150 }, (_v, i) => ({ fid: i, app_fid: 1, url: 'https://a.example/n', token: 'a' + i }));
    rows.push({ fid: 999, app_fid: 2, url: 'https://b.example/n', token: 'b0' });
    const store = memoryStore(rows);
    const calls: { url: string; body: any }[] = [];
    const fake = async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      const tokens: string[] = body.tokens;
      return { ok: true, status: 200, json: async () => ({ result: { successfulTokens: tokens.filter(t => t !== 'a3' && t !== 'a4'), invalidTokens: tokens.filter(t => t === 'a3'), rateLimitedTokens: tokens.filter(t => t === 'a4') } }) };
    };
    const r = await sendToAll(store, { title: 'Hi', body: 'Room open', targetUrl: 'https://www.noxbingo.io/miniapp', notificationId: 'n1' }, fake);
    assert.equal(calls.length, 3);
    assert.ok(calls.every(c => c.body.tokens.length <= 100 && c.body.notificationId === 'n1'));
    assert.deepEqual(r, { subscribers: 151, sent: 149, rateLimited: 1, invalidRemoved: 1, failedRequests: 0 });
    assert.ok(!store.rows.some(x => x.token === 'a3'));
  });

  it('only links to the site itself', () => {
    assert.equal(targetUrlFor(undefined), 'https://www.noxbingo.io/miniapp');
    assert.equal(targetUrlFor('/whitepaper'), 'https://www.noxbingo.io/whitepaper');
    assert.equal(targetUrlFor('https://evil.example'), null);
    assert.equal(targetUrlFor('//evil.example'), null);
  });
});
