import './setupEnv';
import { before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PGlite } from '@electric-sql/pglite';
import { createTestDb } from './pgliteStore';
import { createReferrals, ReferralRpc, Referrals } from '../src/referrals';
import { geoForIp, parseProxycheck, priceMultiplierFor, setGeoLookupForTests } from '../src/geo';
import { buildNextConfig, getConfig } from '../src/gameConfig';
import { GameConfig } from '../src/types';
import {
  createRoom,
  getPayoutAmount,
  markFreeEntry,
  playerBundle,
  regionalBundle,
  roomEvents,
  setWallet,
  treasuryShareOren,
} from '../src/RoomManager';

const WALLET = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

describe('Nigeria pricing', () => {
  const on = { nigeriaPricingEnabled: true, nigeriaDiscountPercent: 36.67, nigeriaVpnCheck: true, nigeriaTimeZoneCheck: true };

  it('discounts only a confirmed Nigerian connection', () => {
    const ng = { country: 'NG', proxy: false };
    assert.equal(priceMultiplierFor(on, ng, 'Africa/Lagos').region, 'NG');
    assert.ok(Math.abs(priceMultiplierFor(on, ng, 'Africa/Lagos').multiplier - 0.6333) < 1e-9);
    // VPN / proxy / data centre: normal price.
    assert.equal(priceMultiplierFor(on, { country: 'NG', proxy: true }, 'Africa/Lagos').multiplier, 1);
    // Device time zone elsewhere: normal price.
    assert.equal(priceMultiplierFor(on, ng, 'Europe/London').multiplier, 1);
    assert.equal(priceMultiplierFor(on, ng, undefined).multiplier, 1);
    // Other countries and unknown lookups: normal price.
    assert.equal(priceMultiplierFor(on, { country: 'GB', proxy: false }, 'Africa/Lagos').multiplier, 1);
    assert.equal(priceMultiplierFor(on, { country: null, proxy: false }, 'Africa/Lagos').multiplier, 1);
    // Switched off by the admin.
    assert.equal(priceMultiplierFor({ ...on, nigeriaPricingEnabled: false }, ng, 'Africa/Lagos').multiplier, 1);
    // Each check can be turned off.
    assert.equal(priceMultiplierFor({ ...on, nigeriaVpnCheck: false }, { country: 'NG', proxy: true }, 'Africa/Lagos').region, 'NG');
    assert.equal(priceMultiplierFor({ ...on, nigeriaTimeZoneCheck: false }, ng, undefined).region, 'NG');
  });

  it('turns 3.00 into 1.90 and cuts every bundle the same', () => {
    const m = priceMultiplierFor(on, { country: 'NG', proxy: false }, 'Africa/Lagos').multiplier;
    assert.equal(regionalBundle({ id: 'single', cardCount: 1, priceGBP: 3, label: '1 Card' }, m).priceGBP, 1.9);
    assert.equal(regionalBundle({ id: 'triple', cardCount: 3, priceGBP: 9, label: '3 Cards' }, m).priceGBP, 5.7);
    assert.equal(regionalBundle({ id: 'x', cardCount: 1, priceGBP: 3, label: '' }, 1).priceGBP, 3);
  });

  it('reads proxycheck answers', () => {
    assert.deepEqual(parseProxycheck('1.2.3.4', { status: 'ok', '1.2.3.4': { isocode: 'NG', proxy: 'no', type: 'Business' } }), { country: 'NG', proxy: false });
    assert.deepEqual(parseProxycheck('1.2.3.4', { status: 'ok', '1.2.3.4': { isocode: 'NG', proxy: 'yes', type: 'VPN' } }), { country: 'NG', proxy: true });
    assert.deepEqual(parseProxycheck('1.2.3.4', { status: 'ok', '1.2.3.4': { isocode: 'NG', proxy: 'no', type: 'Hosting' } }), { country: 'NG', proxy: true });
    assert.equal(parseProxycheck('1.2.3.4', { status: 'denied', message: 'limit' }), null);
    assert.equal(parseProxycheck('1.2.3.4', null), null);
  });

  it('caches lookups and treats failures and private addresses as unknown', async () => {
    let calls = 0;
    setGeoLookupForTests(async () => {
      calls++;
      return { country: 'NG', proxy: false };
    });
    assert.deepEqual(await geoForIp('41.58.1.1'), { country: 'NG', proxy: false });
    await geoForIp('41.58.1.1');
    assert.equal(calls, 1);
    assert.deepEqual(await geoForIp('192.168.1.5'), { country: null, proxy: false });
    assert.equal(calls, 1);
    setGeoLookupForTests(async () => null);
    assert.deepEqual(await geoForIp('41.58.1.2'), { country: null, proxy: false });
    setGeoLookupForTests(async () => {
      throw new Error('down');
    });
    assert.deepEqual(await geoForIp('41.58.1.3'), { country: null, proxy: false });
    setGeoLookupForTests(null);
  });

  it('gives each player their own price, stake and payout', () => {
    const m = 1 - 36.67 / 100;
    const { room, messages } = createRoom(randomUUID(), 'Ada', null, undefined, true, m);
    const pid = room.hostId;
    const created = messages.find(msg => msg.type === 'room_created') as { bundles: { priceGBP: number }[]; regionalPricing: string };
    assert.equal(created.regionalPricing, 'NG');
    const normal = room.bundles[0].priceGBP;
    assert.equal(created.bundles[0].priceGBP, Math.round(normal * m * 100) / 100);
    const player = room.players.get(pid)!;
    assert.equal(playerBundle(room, player, room.bundles[0].id)!.priceGBP, created.bundles[0].priceGBP);
  });

  it('validates the admin settings', () => {
    const next = buildNextConfig({ nigeriaDiscountPercent: 40, nigeriaVpnCheck: false, referralMaxRewarded: 3, referralRewardNox: 100 } as Partial<GameConfig>);
    assert.equal(next.nigeriaDiscountPercent, 40);
    assert.equal(next.nigeriaVpnCheck, false);
    assert.equal(next.referralMaxRewarded, 3);
    assert.throws(() => buildNextConfig({ nigeriaDiscountPercent: 95 } as Partial<GameConfig>));
    assert.throws(() => buildNextConfig({ referralMaxRewarded: -1 } as Partial<GameConfig>));
  });
});

describe('referral free game seat', () => {
  it('enters the 1-card bundle with a real stake, and gives the game back if the player leaves', () => {
    const { room } = createRoom(randomUUID(), 'Bo', null, undefined, true, 1);
    const pid = room.hostId;
    assert.equal(markFreeEntry(pid, room.code, 'u1').room, null, 'needs a wallet first');
    setWallet(pid, WALLET);
    const { room: entered } = markFreeEntry(pid, room.code, 'u1');
    assert.ok(entered);
    const player = room.players.get(pid)!;
    assert.equal(player.paidEntryFee, true);
    assert.equal(player.bundleId, 'single');
    assert.equal(player.paymentCurrency, 'FREE');
    assert.ok(player.amountPaidOren > 0);
    assert.equal(treasuryShareOren(player), 0);
    room.winningPlayerId = pid;
    room.winnerIds = [pid];
    assert.equal(getPayoutAmount(room, pid), player.amountPaidOren * room.soloMultipliers.single);
    assert.equal(markFreeEntry(pid, room.code, 'u1').room, null, 'only once');
  });

  it('reports an unused free game when the seat goes before the game starts', async () => {
    const { leaveRoom } = await import('../src/RoomManager');
    const { room } = createRoom(randomUUID(), 'Cy', null, undefined, true, 1);
    const pid = room.hostId;
    setWallet(pid, WALLET);
    markFreeEntry(pid, room.code, 'u2');
    const seen: string[] = [];
    const listener = ({ userId }: { userId: string }) => seen.push(userId);
    roomEvents.on('free_game_unused', listener);
    leaveRoom(pid);
    roomEvents.off('free_game_unused', listener);
    assert.deepEqual(seen, ['u2']);
  });
});

describe('referrals (database)', () => {
  let db: PGlite;
  let referrals: Referrals;
  let config: GameConfig;

  async function newUser(hoursOld = 0): Promise<string> {
    const id = randomUUID();
    await db.query(`insert into auth.users(id, created_at) values ($1, now() - make_interval(hours => $2))`, [id, hoursOld]);
    return id;
  }

  before(async () => {
    db = await createTestDb();
    await db.exec(`alter table auth.users add column created_at timestamptz not null default now()`);
    await db.exec(readFileSync(join(__dirname, '..', 'supabase', 'migrations', '20261223000000_referrals.sql'), 'utf8'));
    await db.exec(readFileSync(join(__dirname, '..', 'supabase', 'migrations', '20261224000000_referral_reward_each.sql'), 'utf8'));
    const rpc: ReferralRpc = async <T>(fn: string, params: Record<string, unknown>) => {
      const keys = Object.keys(params);
      const args = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
      const { rows } = await db.query<{ r: T }>(`select ${fn}(${args}) as r`, keys.map(k => params[k]));
      return rows[0].r;
    };
    referrals = createReferrals(rpc, () => config);
  });

  beforeEach(() => {
    config = { ...getConfig(), referralEnabled: true, referralMaxRewarded: 5, referralRewardNox: 250, referralRewardFreeGames: 1 };
  });

  it('gives each player one stable invite code', async () => {
    const u = await newUser();
    const code = await referrals.codeFor(u);
    assert.match(code, /^[A-Z2-9]{8}$/);
    assert.equal(await referrals.codeFor(u), code);
  });

  it('only new accounts can join through a link, once, and never their own', async () => {
    const referrer = await newUser(500);
    const code = await referrals.codeFor(referrer);
    assert.equal(await referrals.claim(referrer, code), 'self');
    assert.equal(await referrals.claim(await newUser(), 'NOPE2345'), 'unknown_code');
    assert.equal(await referrals.claim(await newUser(24 * 30), code), 'too_old');
    const friend = await newUser();
    assert.equal(await referrals.claim(friend, code.toLowerCase()), 'ok');
    assert.equal(await referrals.claim(friend, code), 'already_referred');
  });

  it('each friend who pays earns 250 NOX and a free game, for the first 5 friends only', async () => {
    const referrer = await newUser(500);
    const code = await referrals.codeFor(referrer);
    const friends: string[] = [];
    for (let i = 0; i < 7; i++) {
      const f = await newUser();
      await referrals.claim(f, code);
      friends.push(f);
    }
    // Signing up alone does not count.
    assert.equal((await referrals.summary(referrer)).qualified, 0);
    await referrals.qualify(friends[0]);
    let s = await referrals.summary(referrer);
    assert.deepEqual([s.qualified, s.rewardsGranted, s.noxTotal, s.freeGames], [1, 1, 250, 1]);
    // Paying twice still counts once.
    await referrals.qualify(friends[0]);
    assert.equal((await referrals.summary(referrer)).rewardsGranted, 1);
    // NOX is handed over once.
    assert.equal(await referrals.takeNox(referrer), 250);
    assert.equal(await referrals.takeNox(referrer), 0);
    for (const f of friends.slice(1)) await referrals.qualify(f);
    s = await referrals.summary(referrer);
    // 7 friends played, only 5 are rewarded.
    assert.deepEqual([s.invited, s.qualified, s.rewardsGranted, s.noxTotal, s.freeGames], [7, 7, 5, 1250, 5]);
    assert.equal(await referrals.takeNox(referrer), 1000);
  });

  it('a free game is used once and can be given back', async () => {
    const referrer = await newUser(500);
    const code = await referrals.codeFor(referrer);
    const f = await newUser();
    await referrals.claim(f, code);
    await referrals.qualify(f);
    assert.equal(await referrals.useFreeGame(referrer), true);
    assert.equal(await referrals.useFreeGame(referrer), false);
    await referrals.refundFreeGame(referrer);
    assert.equal((await referrals.summary(referrer)).freeGames, 1);
    assert.equal(await referrals.useFreeGame(referrer), true);
  });

  it('nothing is granted while referrals are switched off', async () => {
    const referrer = await newUser(500);
    const code = await referrals.codeFor(referrer);
    const f = await newUser();
    await referrals.claim(f, code);
    config.referralEnabled = false;
    await referrals.qualify(f);
    assert.equal((await referrals.summary(referrer)).qualified, 0);
  });
});
