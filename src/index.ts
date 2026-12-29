import http from 'http';
import express from 'express';
import cors from 'cors';
import WebSocket, { WebSocketServer } from 'ws';
import { v4 as uuidv4 } from 'uuid';
import { ClientMessage, Room } from './types';
// (Room is also used by the reconnect snapshot below.)
import { createRoom, joinRoom, leaveRoom, startGame, drawBall, getPlayerRoom, getRoom, setWallet, markEntryFeePaid, markFreeEntry, playerBundle, bundlesForPlayer, removePlayer, roomEvents, getPayoutAmount, orenEquivalent, usdtEquivalent, isPracticeRoom, markPracticeRoom, markFreeMultiplayerRoom, markDisconnected, resumePlayer, getResumeToken, singleCardSoloPrize, toPayableOren } from './RoomManager';
import { recordSolQuote, minLamportsForPayment } from './solQuotes';
import { TREASURY_PUBLIC_KEY, payWinner, payJackpot, verifyEntryFeePayment, verifySolEntryFeePayment } from './solana';
import { getSolUsdPrice } from './pyth';
import { getConfig, loadConfigFromDb } from './gameConfig';
import { adminRouter, requireAdminAuth } from './admin';
import { randomBytes } from 'crypto';
import { challengeMessage, cleanWallet, verifyWalletSignature } from './walletProof';
import { verifyFarcasterBase64Quirk } from './farcasterProof';
import { claimSignature, startPayoutRecord, finishPayoutRecord } from './usedSignatures';
import { userIdFromToken, recordGameResult } from './profileStats';
import { createShareResult, setShareName } from './shareResults';
import { gameLogRow, recordGame } from './gameLog';
import { appKeyVerifierFromEnv, createNotificationAdminRouter, createSupabaseTokenStore, createWebhookRouter } from './miniappNotifications';
import { allowGuestGame, awardGuestPrize, createGuestPrizeAdminRouter, createGuestPrizeRouter, GuestPrizeDeps, HeldGuestPrizes, loadGuestPrizeSettings, PayoutResult, startGuestPrizeJobs } from './guestPrizes';
import { createSupabaseGuestPrizeStore } from './guestPrizeStore';
import { geoForIp, GeoInfo, priceMultiplierFor } from './geo';
import { createReferralRouter, createReferrals, Referrals, supabaseReferralRpc } from './referrals';

const PORT = parseInt(process.env.PORT || '3001');

// ── Abuse limits ───────────────────────────────────────────────────
// Game messages are tiny; anything bigger than this is not a real client.
const MAX_PAYLOAD_BYTES = 16 * 1024;
// Per connection: at most this many messages per window, else disconnected.
const RATE_WINDOW_MS = 10_000;
const RATE_MAX_MESSAGES = 40;
// Per IP: simultaneous connections allowed.
const MAX_CONNECTIONS_PER_IP = 20;
// Dead-connection detection (mobile networks drop silently).
const HEARTBEAT_MS = 30_000;

// base58, 64-byte signatures encode to 86-88 characters.
const SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;

// One shared HTTP server carries both the admin REST API (Express)
// and the game WebSocket server, so Render only needs to expose a
// single port for the whole backend.
const app = express();
app.use(cors());
app.use(express.json());
app.use('/admin', adminRouter);

// Farcaster Mini App notifications: the client's signed add/remove events,
// and the admin's announcements to players who turned notifications on.
const notificationTokens = createSupabaseTokenStore();
const verifyAppKey = appKeyVerifierFromEnv();
if (!verifyAppKey) console.warn('[notify] NEYNAR_API_KEY is not set: Farcaster notification sign-ups are refused until it is.');
app.use('/farcaster/webhook', createWebhookRouter(notificationTokens, verifyAppKey));
app.use('/admin/notifications', requireAdminAuth, createNotificationAdminRouter(notificationTokens, verifyAppKey));

// Public, unauthenticated — just a live price quote for display. The
// client hits this instead of calling Pyth's Hermes API directly,
// since that's a browser-side CORS problem, not a security one; the
// actual payment verification already calls Pyth server-side
// regardless of what this endpoint returns.
//
// Cached for a few seconds so a flood of requests can't be turned into
// a flood of upstream Pyth calls.
let priceCache: { price: number; at: number } | null = null;
// Public switches the lobby needs before a room exists.
app.get('/features', (_req, res) => {
  res.json({ freeMultiplayer: getConfig().freeMultiplayerEnabled });
});

app.get('/sol-price', async (_req, res) => {
  if (priceCache && Date.now() - priceCache.at < 10_000) {
    res.json({ price: priceCache.price });
    return;
  }
  try {
    const price = await getSolUsdPrice();
    priceCache = { price, at: Date.now() };
    recordSolQuote(price, priceCache.at);
    res.json({ price });
  } catch (err) {
    console.error('GET /sol-price failed:', err);
    res.status(502).json({ error: 'Could not fetch live SOL price right now.' });
  }
});

// Guest prizes (master switch: GUEST_PRIZE_ENABLED). Switched off, none of
// this exists: no routes, no job, no new messages.
const guestPrizeSettings = loadGuestPrizeSettings();
const guestPrizes: GuestPrizeDeps | null = guestPrizeSettings.enabled
  ? {
      settings: guestPrizeSettings,
      store: createSupabaseGuestPrizeStore(),
      prizeAmount: () => singleCardSoloPrize(getConfig()),
      userIdFromToken,
      payout: payGuestPrize,
    }
  : null;
const heldGuestPrizes = guestPrizes ? new HeldGuestPrizes(guestPrizes.store) : null;
if (guestPrizes && heldGuestPrizes) {
  app.use('/guest-prize', createGuestPrizeRouter(guestPrizes));
  app.use('/admin/guest-prizes', requireAdminAuth, createGuestPrizeAdminRouter(guestPrizes));
  startGuestPrizeJobs(guestPrizes.store);
  roomEvents.on('room_closed', ({ roomCode }: { roomCode: string }) => {
    void heldGuestPrizes.roomClosed(roomCode);
  });
}

// Referral invites (see referrals.ts). Without database access they are off.
const referralRpc = supabaseReferralRpc();
const referrals: Referrals | null = referralRpc ? createReferrals(referralRpc, getConfig) : null;
if (referrals) {
  app.use('/referrals', createReferralRouter(referrals, getConfig, userIdFromToken));
  app.get('/admin/referral-stats', requireAdminAuth, async (_req, res) => {
    try {
      res.json(await referrals.stats());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load referral stats' });
    }
  });
  // A free game whose game never started goes back to the player.
  roomEvents.on('free_game_unused', ({ userId }: { userId: string }) => {
    referrals.refundFreeGame(userId).catch(err => console.error('[referral] refund of a free game failed:', err));
  });
}

// What the server sees for the admin's own connection, to check the
// Nigeria price detection (and TRUST_PROXY_HOPS) from the dashboard.
app.get('/admin/geo-check', requireAdminAuth, async (req, res) => {
  const ip = clientIp(req);
  const geo = await geoForIp(ip);
  const timeZone = typeof req.query.tz === 'string' ? req.query.tz : null;
  const { region } = priceMultiplierFor(getConfig(), geo, timeZone);
  res.json({ ip, country: geo.country, vpnOrProxy: geo.proxy, timeZone, nigeriaPrice: region === 'NG' });
});

const server = http.createServer(app);
const wss =new WebSocketServer({ server, maxPayload: MAX_PAYLOAD_BYTES });

const connections = new Map<string, WebSocket>();
const playerNames = new Map<string, string>();
// Connection id -> verified Supabase account id, for signed-in players
// only. Guests never get an entry, so they never reach the leaderboard.
const userIds = new Map<string, string>();
// Players with an entry-fee verification currently in flight. Each
// verification costs RPC credits, so one at a time per player.
const verifying = new Set<string>();
const connectionsPerIp = new Map<string, number>();
const alive = new WeakMap<WebSocket, boolean>();
// Connection id -> id of that player's latest shareable result. Only the
// player who owns a result may set the name shown on its share card.
const shareResultIds = new Map<string, string>();
// The share messages each player was sent at the end of a paid game, kept
// so they can be sent again if the player's connection dropped (phones
// switching apps) and they reconnect or ask for them.
const shareResultMessages = new Map<string, { roomCode: string; messages: object[] }>();
const MAX_KEPT_SHARE_RESULTS = 5000;

function resendShareResult(ws: WebSocket, pid: string, roomCode?: string) {
  const kept = shareResultMessages.get(pid);
  if (!kept || (roomCode && kept.roomCode !== roomCode)) return;
  kept.messages.forEach(msg => send(ws, msg));
}

function send(ws: WebSocket, message: object) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}
// ── Room history for reconnecting players ─────────────────────────
// Every room-wide game event is kept, so a player who reconnects can be
// replayed everything they missed (balls, bonuses, the result, payouts)
// and end up with exactly the same screen as everyone else.
const REPLAYED_EVENT_TYPES = new Set([
  'players_update', 'player_joined', 'player_left', 'game_starting', 'ball_drawn',
  'bingo', 'nox_bonus', 'game_over', 'payout_sent', 'payout_error',
  'jackpot_won', 'jackpot_paid', 'jackpot_payout_error', 'entry_fee_confirmed',
]);
const MAX_ROOM_HISTORY = 500;
const roomHistory = new Map<string, object[]>();

function recordRoomEvent(roomCode: string, message: object) {
  const type = (message as { type?: unknown }).type;
  if (typeof type !== 'string' || !REPLAYED_EVENT_TYPES.has(type)) return;
  const history = roomHistory.get(roomCode) ?? [];
  history.push(message);
  if (history.length > MAX_ROOM_HISTORY) history.shift();
  roomHistory.set(roomCode, history);
}

roomEvents.on('room_closed', ({ roomCode, playerIds }: { roomCode: string; playerIds: string[] }) => {
  roomHistory.delete(roomCode);
  for (const pid of playerIds) {
    if (!connections.has(pid)) userIds.delete(pid);
  }
});

/**
 * Brings a reconnected player fully up to date: their own seat details,
 * their cards, then every room event in order. The client resets its
 * game state on resume_ok and rebuilds it from these messages.
 */
function sendResumeSnapshot(ws: WebSocket, room: Room, pid: string) {
  const player = room.players.get(pid);
  send(ws, { type: 'resume_ok', roomCode: room.code, playerId: pid });
  send(ws, {
    type: 'room_created',
    roomCode: room.code,
    playerId: pid,
    hostId: room.hostId,
    maxPlayers: room.maxPlayers,
    noxBonusDisplay: room.noxBonusDisplay,
    orenToGbpRate: room.orenToGbpRate,
    gbpToUsdtRate: room.gbpToUsdtRate,
    bundles: bundlesForPlayer(room, player),
    jackpotEnabled: room.jackpotEnabled,
    jackpotAmountOren: room.jackpotAmountOren,
    regionalPricing: player?.priceMultiplier !== undefined && player.priceMultiplier < 1 ? 'NG' : null,
    practice: isPracticeRoom(room.code),
    isSolo: room.isSolo,
    soloMultipliers: room.soloMultipliers,
    rakePercent: room.rakePercent,
  });
  if (room.phase !== 'waiting' && player && player.cards.length > 0) {
    send(ws, { type: 'cards_dealt', cards: player.cards });
  }
  for (const msg of roomHistory.get(room.code) ?? []) send(ws, msg);
  // Kept out of the room history because the claim token is a secret. Only
  // this seat's holder gets here, with the seat's own resume token.
  heldGuestPrizes?.resend(room.code, msg => send(ws, msg));
  resendShareResult(ws, pid, room.code);
  send(ws, { type: 'resume_complete', roomCode: room.code });
}

function broadcastToRoom(roomCode: string, message: object, excludePlayerId?: string) {
  recordRoomEvent(roomCode, message);
  connections.forEach((ws, playerId) => {
    const room = getPlayerRoom(playerId);
    if (room && room.code === roomCode && playerId !== excludePlayerId) {
      send(ws, message);
    }
  });
}

// The left-most X-Forwarded-For entry is whatever the client chose to send,
// so it can't be trusted. Behind N trusted proxies (Render = 1) the real
// client address is the N-th entry from the RIGHT. With no proxy
// configured, use the socket address.
const TRUST_PROXY_HOPS = Math.max(0, parseInt(process.env.TRUST_PROXY_HOPS || '0', 10) || 0);
function clientIp(req: http.IncomingMessage): string {
  if (TRUST_PROXY_HOPS > 0) {
    const fwd = req.headers['x-forwarded-for'];
    const parts = (Array.isArray(fwd) ? fwd.join(',') : fwd || '')
      .split(',')
      .map(x => x.trim())
      .filter(Boolean);
    const picked = parts[parts.length - TRUST_PROXY_HOPS];
    if (picked) return picked;
  }
  return req.socket.remoteAddress || 'unknown';
}

// ── Input validation ───────────────────────────────────────────────
function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20);
  return name.length > 0 ? name : null;
}

// Name shown on a share card. Farcaster usernames are restricted to their
// real character set; typed names must not look like a link.
function cleanShareName(raw: unknown, source: 'farcaster' | 'typed'): string | null {
  if (typeof raw !== 'string') return null;
  let name = raw.replace(/[\u0000-\u001f\u007f<>]/g, '').trim();
  if (source === 'typed') {
    name = name.replace(/^@+/, '').trim();
    if (/http|www\.|\.com/i.test(name)) return null;
  } else if (!/^[a-z0-9_.-]+$/.test(name)) {
    return null;
  }
  name = name.slice(0, 20);
  return name.length > 0 ? name : null;
}

// Saves each player's result when a paid game ends and tells them its id,
// so they can share it. Amounts come from the room, never from a client.
function recordShareResults(room: Room, winnerIds: string[], noxBonusHits: Map<string, number>, jackpotOren: number) {
  if (isPracticeRoom(room.code)) return;
  room.players.forEach((player, pid) => {
    const isWinner = winnerIds.includes(pid);
    const amountOren = isWinner
      ? Math.floor(getPayoutAmount(room, pid) * 100) / 100
      : player.paymentCurrency === 'FREE'
        ? 0 // a free game lost nothing: no "lost X OREN" card
        : Math.round(player.amountPaidOren * 100) / 100;
    if (!(amountOren > 0)) return;
    const noxBonus = (noxBonusHits.get(pid) ?? 0) * room.noxBonusDisplay;
    const jackpot = isWinner ? jackpotOren : 0;
    void createShareResult({ roomCode: room.code, outcome: isWinner ? 'win' : 'loss', amountOren, noxBonus, jackpotOren: jackpot })
      .then(resultId => {
        if (!resultId) return;
        shareResultIds.set(pid, resultId);
        const messages: object[] = [{ type: 'share_result', resultId, outcome: isWinner ? 'win' : 'loss', amountOren, noxBonus }];
        if (jackpot > 0) messages.push({ type: 'share_result_jackpot', resultId, jackpotOren: jackpot });
        shareResultMessages.delete(pid);
        shareResultMessages.set(pid, { roomCode: room.code, messages });
        if (shareResultMessages.size > MAX_KEPT_SHARE_RESULTS) {
          const oldest = shareResultMessages.keys().next().value;
          if (oldest !== undefined) shareResultMessages.delete(oldest);
        }
        const ws = connections.get(pid);
        if (ws) messages.forEach(msg => send(ws, msg));
      });
  });
}

function looksUncertain(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /not confirmed|timeout|timed out|expired|block height exceeded/i.test(msg);
}

// Payout handlers take the Room OBJECT captured at the moment of the
// win, not a lookup by player id afterwards. The old lookup silently
// skipped the payout whenever the winner's connection dropped between
// the winning ball and the transfer starting — exactly what happens on
// mobile. The wallet and amount are read synchronously, before any await.
async function handleWinnerPayout(room: Room, winnerId: string) {
  const roomCode = room.code;
  // Free practice games never pay anything.
  if (isPracticeRoom(roomCode)) return;
  const winner = room.players.get(winnerId);
  const wallet = winner?.walletAddress;
  if (!winner || !wallet) {
    console.error('[payout] winner has no wallet, room ' + roomCode + ', player ' + winnerId);
    broadcastToRoom(roomCode, {
      type: 'payout_error',
      message: 'Winner has no connected wallet — payout could not be sent.',
    });
    return;
  }

  const totalPrize = toPayableOren(getPayoutAmount(room, winnerId));
  if (!(totalPrize > 0)) {
    console.error('[payout] computed prize is 0, room ' + roomCode);
    return;
  }

  // Read before any await — the connection (and its entry) may be gone by then.
  const winnerUserId = userIds.get(winnerId);

  const recordId = await startPayoutRecord('prize', roomCode, wallet, totalPrize);
  try {
    const txSignature = await payWinner(wallet, totalPrize);
    await finishPayoutRecord(recordId, 'sent', txSignature);
    if (winnerUserId) void recordGameResult(winnerUserId, 0, 0, totalPrize);
    broadcastToRoom(roomCode, { type: 'payout_sent', winnerId, txSignature, amount: totalPrize });
  } catch (err) {
    console.error('payWinner failed:', err);
    const unsure = looksUncertain(err);
    await finishPayoutRecord(recordId, unsure ? 'unconfirmed' : 'failed', null, err instanceof Error ? err.message : String(err));
    broadcastToRoom(roomCode, {
      type: 'payout_error',
      message: 'Payout failed. Support may need to send the prize manually.',
    });
  }
}

// Fires after a 'jackpot_won' message — completely separate transfer
// from the normal prize, sent in addition to it, never instead of it.
async function handleJackpotPayout(room: Room, winnerId: string, amount: number) {
  const roomCode = room.code;
  if (isPracticeRoom(roomCode)) return;
  const winner = room.players.get(winnerId);
  const wallet = winner?.walletAddress;
  if (!winner || !wallet) {
    console.error('[JACKPOT] winner has no wallet, room ' + roomCode + ', player ' + winnerId);
    broadcastToRoom(roomCode, {
      type: 'jackpot_payout_error',
      message: 'Jackpot winner has no connected wallet — jackpot could not be sent.',
    });
    return;
  }

  const winnerUserId = userIds.get(winnerId);

  const recordId = await startPayoutRecord('jackpot', roomCode, wallet, amount);
  try {
    const txSignature = await payJackpot(wallet, amount);
    await finishPayoutRecord(recordId, 'sent', txSignature);
    if (winnerUserId) void recordGameResult(winnerUserId, 0, 0, amount);
    broadcastToRoom(roomCode, { type: 'jackpot_paid', winnerId, txSignature, amount });
  } catch (err) {
    console.error('payJackpot failed:', err);
    const unsure = looksUncertain(err);
    await finishPayoutRecord(recordId, unsure ? 'unconfirmed' : 'failed', null, err instanceof Error ? err.message : String(err));
    broadcastToRoom(roomCode, {
      type: 'jackpot_payout_error',
      message: 'Jackpot payout failed. Support may need to send it manually.',
    });
  }
}

// Same transfer and same payout ledger as a game win. A function
// declaration, so the guest prize setup near the top of this file can use it.
async function payGuestPrize(wallet: string, amount: number, roomCode: string): Promise<PayoutResult> {
  const recordId = await startPayoutRecord('prize', roomCode, wallet, amount);
  try {
    const txSignature = await payWinner(wallet, amount);
    await finishPayoutRecord(recordId, 'sent', txSignature);
    return { ok: true, txSignature };
  } catch (err) {
    console.error('payWinner failed (guest prize):', err);
    const unconfirmed = looksUncertain(err);
    const error = err instanceof Error ? err.message : String(err);
    await finishPayoutRecord(recordId, unconfirmed ? 'unconfirmed' : 'failed', null, error);
    return { ok: false, unconfirmed, error };
  }
}

// Verify on-chain, then burn the signature (one use only), then credit
// the player. Order matters: verify first so a payment that simply
// isn't confirmed yet can be retried; claim second so the same
// transaction can never be credited twice.
async function processEntryFee(
  ws: WebSocket,
  playerId: string,
  walletAddress: string,
  room: Room,
  txSignature: string,
  bundleId: string,
  currency: 'OREN' | 'SOL'
) {
  // At this player's own price (regional discount, if any).
  const bundle = playerBundle(room, room.players.get(playerId), bundleId);
  if (!bundle) {
    send(ws, { type: 'entry_fee_rejected', message: 'Unknown bundle selected.' });
    return;
  }

  let result: { ok: boolean; reason?: string };
  if (currency === 'OREN') {
    result = await verifyEntryFeePayment(txSignature, walletAddress, orenEquivalent(room, bundle));
  } else {
    // SOL: the amount owed depends on the live price, so the payment is
    // checked against the price this server quoted shortly before the
    // payment's block time (see solQuotes.ts).
    const expectedUsdt = usdtEquivalent(room, bundle);
    // The live price is only needed when no quote is on record for the
    // moment the player paid.
    const livePrice = await getSolUsdPrice().catch(err => {
      console.warn('[sol-price] live price unavailable at verification:', err instanceof Error ? err.message : err);
      return null;
    });
    result = await verifySolEntryFeePayment(txSignature, walletAddress, blockTime =>
      minLamportsForPayment(expectedUsdt, blockTime, livePrice)
    );
  }

  if (!result.ok) {
    send(ws, { type: 'entry_fee_rejected', message: result.reason || 'Could not verify that payment on-chain.' });
    return;
  }

  const claim = await claimSignature(txSignature, walletAddress, room.code);
  if (claim === 'duplicate') {
    send(ws, { type: 'entry_fee_rejected', message: 'This payment has already been used for an entry.' });
    return;
  }
  if (claim === 'error') {
    send(ws, { type: 'entry_fee_rejected', message: 'Could not record your payment right now — try again in a moment.' });
    return;
  }

  const { room: updatedRoom, messages } = markEntryFeePaid(playerId, bundle.id, currency, room.code, walletAddress);
  if (updatedRoom) {
    messages.forEach(msg => broadcastToRoom(updatedRoom.code, msg));
    // A friend who joined through an invite link counts once they pay.
    const payerUserId = userIds.get(playerId);
    if (referrals && payerUserId) void referrals.qualify(payerUserId);
  } else {
    // Verified and recorded, but the player can no longer be credited
    // (left the room, or the game started meanwhile). Log it so it can
    // be refunded by hand.
    console.error('[entry-fee] verified but NOT credited — refund may be needed. sig=' + txSignature + ' wallet=' + walletAddress + ' room=' + room.code);
    messages.forEach(msg => send(ws, msg));
  }
}

// Auto-removal from the wallet-connect timeout fires on its own timer,
// not as a direct response to a client message, so it comes through
// as an event instead of an inline return value.
roomEvents.on('player_removed', ({ roomCode, playerId, messages, reason }) => {
  messages.forEach((msg: object) => broadcastToRoom(roomCode, msg));
  const ws = connections.get(playerId);
  if (ws) {
    send(ws, { type: 'removed_from_room', reason });
    ws.close();
  }
  connections.delete(playerId);
  playerNames.delete(playerId);
  userIds.delete(playerId);
  console.log('Player ' + playerId + ' auto-removed from ' + roomCode + ' (' + reason + ')');
});

// Drop connections that stopped answering pings (silent mobile drops),
// so ghost players don't linger in rooms.
const heartbeat = setInterval(() => {
  wss.clients.forEach(client => {
    if (alive.get(client) === false) {
      client.terminate();
      return;
    }
    alive.set(client, false);
    client.ping();
  });
}, HEARTBEAT_MS);
wss.on('close', () => clearInterval(heartbeat));

wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
  // Without an 'error' listener, any protocol error from a client
  // (oversized message, malformed frame) is an unhandled event that
  // CRASHES the whole server — one bad connection taking down every
  // game. Log it and let the 'close' handler below clean up.
  ws.on('error', (err: Error) => {
    console.warn('WebSocket error: ' + err.message);
  });

  const ip = clientIp(req);
  const open = connectionsPerIp.get(ip) ?? 0;
  if (open >= MAX_CONNECTIONS_PER_IP) {
    ws.close(1013, 'Too many connections');
    return;
  }
  connectionsPerIp.set(ip, open + 1);
  // Where this connection is from, for regional prices. Rooms are only
  // created or joined once this is known (or has failed: normal price).
  let geo: GeoInfo | null = null;
  const geoReady = geoForIp(ip).then(info => {
    geo = info;
  });
  function priceMultiplier(timeZone: unknown): number {
    return geo ? priceMultiplierFor(getConfig(), geo, timeZone).multiplier : 1;
  }

  // `let`, not `const`: when this connection resumes a held seat, it takes
  // over that seat's original player id, and every handler below then
  // acts for that seat.
  let playerId = uuidv4();
  connections.set(playerId, ws);
  alive.set(ws, true);
  ws.on('pong', () => alive.set(ws, true));
  console.log('Player connected: ' + playerId);

  // One-time challenge for this connection. A wallet is only accepted once
  // it has signed this message, which proves the player controls it.
  const challengeNonce = randomBytes(16).toString('hex');
  const walletChallenge = challengeMessage(challengeNonce);
  send(ws, { type: 'wallet_challenge', message: walletChallenge });

  let windowStart = Date.now();
  let windowCount = 0;
  let identifyAttempts = 0;
  // While a login token is being checked, game-defining messages wait for
  // the answer, so "signed in or guest" is always settled before a room
  // is created or started.
  let pendingIdentify: Promise<void> | null = null;

  // Leave any room this connection is already in before it creates or
  // joins another, so it can never sit in two rooms at once.
  function leaveCurrentRoom() {
    const { roomCode, messages } = leaveRoom(playerId);
    if (roomCode) messages.forEach(msg => broadcastToRoom(roomCode, msg));
  }

  ws.on('message', (data: Buffer) => {
    const now = Date.now();
    if (now - windowStart > RATE_WINDOW_MS) {
      windowStart = now;
      windowCount = 0;
    }
    if (++windowCount > RATE_MAX_MESSAGES) {
      console.warn('Rate limit hit, closing ' + playerId + ' (' + ip + ')');
      ws.close(1008, 'Rate limit exceeded');
      return;
    }

    try {
      const parsed: unknown = JSON.parse(data.toString());
      if (!parsed || typeof parsed !== 'object') {
        send(ws, { type: 'error', message: 'Invalid message format' });
        return;
      }
      // The browser sends its Supabase login token once, right after
      // connecting. The token is checked with Supabase itself, so it can't
      // be faked. A few attempts per connection, no more.
      if ((parsed as { type?: unknown }).type === 'identify') {
        const token = (parsed as { accessToken?: unknown }).accessToken;
        if (identifyAttempts < 3 && typeof token === 'string' && token.length >= 20 && token.length <= 4096) {
          identifyAttempts++;
          const p: Promise<void> = userIdFromToken(token)
            .then(uid => {
              if (uid) userIds.set(playerId, uid);
            })
            .catch(() => { /* treated as a guest */ })
            .then(() => {
              if (pendingIdentify === p) pendingIdentify = null;
            });
          pendingIdentify = p;
        }
        return;
      }
      // A reconnecting player takes back their held seat with the secret
      // token the server gave them when they joined.
      if ((parsed as { type?: unknown }).type === 'resume') {
        const resumeToken = (parsed as { resumeToken?: unknown }).resumeToken;
        if (typeof resumeToken !== 'string' || !/^[0-9a-f]{64}$/.test(resumeToken)) {
          send(ws, { type: 'resume_failed', reason: 'invalid' });
          return;
        }
        if (getPlayerRoom(playerId)) {
          send(ws, { type: 'resume_failed', reason: 'already_in_room' });
          return;
        }
        const result = resumePlayer(resumeToken);
        if ('error' in result) {
          send(ws, { type: 'resume_failed', reason: result.error });
          return;
        }
        const seatId = result.playerId;
        const room = result.room;

        // If the old connection is somehow still open (e.g. another tab),
        // it hands over to this one.
        const previous = connections.get(seatId);
        if (previous && previous !== ws) {
          send(previous, { type: 'session_replaced' });
          previous.close(4000, 'Session resumed elsewhere');
        }

        // Carry over anything already known about this connection.
        connections.delete(playerId);
        const uid = userIds.get(playerId);
        if (uid && !userIds.has(seatId)) userIds.set(seatId, uid);
        userIds.delete(playerId);
        playerNames.delete(playerId);

        playerId = seatId;
        connections.set(playerId, ws);
        sendResumeSnapshot(ws, room, playerId);
        result.messages.forEach(msg => broadcastToRoom(room.code, msg, playerId));
        console.log('Player resumed: ' + playerId + ' in ' + room.code);
        return;
      }
      {
        const t = (parsed as { type?: unknown }).type;
        if (pendingIdentify && (t === 'create_room' || t === 'join_room' || t === 'start_game')) {
          void pendingIdentify.then(() => ws.emit('message', data));
          return;
        }
        if (!geo && (t === 'create_room' || t === 'join_room')) {
          void geoReady.then(() => ws.emit('message', data));
          return;
        }
      }

      // The game's end screen asks again if its share result never arrived.
      if ((parsed as { type?: unknown }).type === 'get_share_result') {
        resendShareResult(ws, playerId);
        return;
      }

      // The player picks the name shown on their own share card, once.
      if ((parsed as { type?: unknown }).type === 'set_share_name') {
        const { resultId, displayName, source } = parsed as { resultId?: unknown; displayName?: unknown; source?: unknown };
        if (typeof resultId !== 'string' || shareResultIds.get(playerId) !== resultId) {
          send(ws, { type: 'error', message: 'That result cannot be shared from here.' });
          return;
        }
        if (source !== 'farcaster' && source !== 'typed') {
          send(ws, { type: 'error', message: 'Invalid name source.' });
          return;
        }
        const name = cleanShareName(displayName, source);
        if (!name) {
          send(ws, { type: 'error', message: 'Please enter a name of 1-20 characters, without links.' });
          return;
        }
        void setShareName(resultId, name, source).then(ok => {
          if (ok) send(ws, { type: 'share_name_saved', resultId });
          else send(ws, { type: 'error', message: 'The name for this result is already set.' });
        });
        return;
      }

      const message = parsed as ClientMessage;
      switch (message.type) {
        case 'create_room': {
          const name = cleanName(message.playerName);
          if (!name) {
            send(ws, { type: 'error', message: 'Please enter a valid name (1-20 characters).' });
            return;
          }
          if (verifying.has(playerId)) {
            send(ws, { type: 'error', message: 'Your payment is being verified — one moment.' });
            return;
          }
          // Guest wins are worth real OREN, so free games are limited per IP.
          if (guestPrizes && message.isSolo === true && !userIds.has(playerId) && !allowGuestGame(ip)) {
            send(ws, { type: 'error', message: 'Too many free games from this connection. Please try again later.' });
            return;
          }
          if (message.isSolo !== true && message.free === true && !getConfig().freeMultiplayerEnabled) {
            send(ws, { type: 'error', message: 'Free rooms are turned off right now.' });
            return;
          }
          leaveCurrentRoom();
          playerNames.set(playerId, name);
          const { room, messages } = createRoom(
            playerId,
            name,
            // Wallets are attached later through set_wallet, with proof.
            null,
            typeof message.maxPlayers === 'number' ? message.maxPlayers : undefined,
            message.isSolo === true,
            // Free games have no price.
            (message.isSolo === true && !userIds.has(playerId)) || (message.isSolo !== true && message.free === true)
              ? 1
              : priceMultiplier(message.timeZone)
          );
          // Free games: nothing is paid in and nothing can be won. A solo
          // game started by someone not signed in is always free; a
          // multiplayer room is free when its creator asks for one, and
          // anyone (guest or signed in) can join it with the code.
          const freeMultiplayer = !room.isSolo && message.free === true;
          if ((room.isSolo && !userIds.has(playerId)) || freeMultiplayer) {
            if (freeMultiplayer) markFreeMultiplayerRoom(room);
            else markPracticeRoom(room);
            console.log((freeMultiplayer ? 'Free multiplayer room created: ' : 'Practice (guest) room created: ') + room.code);
            messages.forEach(msg => {
              if (msg.type === 'room_created') {
                Object.assign(msg, { practice: true, jackpotEnabled: false, jackpotAmountOren: 0 });
              }
            });
          }
          messages.forEach(msg => {
            if (msg.type === 'room_created') {
              Object.assign(msg, { isSolo: room.isSolo, soloMultipliers: room.soloMultipliers, rakePercent: room.rakePercent });
            }
            if (msg.type === 'cards_dealt') {
              send(ws, msg);
            } else {
              send(ws, msg);
              broadcastToRoom(room.code, msg, playerId);
            }
          });
          // Secret token that lets this player take their seat back if
          // their connection drops. Sent only to them.
          send(ws, { type: 'session', roomCode: room.code, playerId, resumeToken: getResumeToken(playerId) });
          console.log('Room created: ' + room.code + ' by ' + name);
          break;
        }
        case 'join_room': {
          const name = cleanName(message.playerName);
          if (!name || typeof message.roomCode !== 'string' || message.roomCode.length > 12) {
            send(ws, { type: 'error', message: 'Please enter a valid name and room code.' });
            return;
          }
          if (verifying.has(playerId)) {
            send(ws, { type: 'error', message: 'Your payment is being verified — one moment.' });
            return;
          }
          // Guests join from the free-room form, and may only join free
          // rooms: a paid room needs an account and a wallet.
          const target = getRoom(message.roomCode.toUpperCase());
          if (target && isPracticeRoom(target.code) && !target.isSolo && !getConfig().freeMultiplayerEnabled) {
            send(ws, { type: 'error', message: 'Free rooms are turned off right now.' });
            return;
          }
          if (message.free === true && target && !isPracticeRoom(target.code)) {
            send(ws, { type: 'error', message: 'That is a paid room. Sign in to join it.' });
            return;
          }
          leaveCurrentRoom();
          playerNames.set(playerId, name);
          const { room, messages } = joinRoom(
            message.roomCode.toUpperCase(),
            playerId,
            name,
            null,
            target && isPracticeRoom(target.code) ? 1 : priceMultiplier(message.timeZone)
          );
          if (room) {
            messages.forEach(msg => {
              // room_created carries the JOINER's own playerId, so only the
              // joiner may receive it — everyone else would adopt it as theirs.
              if (msg.type === 'room_created') {
                Object.assign(msg, { isSolo: room.isSolo, soloMultipliers: room.soloMultipliers, rakePercent: room.rakePercent });
                if (isPracticeRoom(room.code)) Object.assign(msg, { practice: true, jackpotEnabled: false, jackpotAmountOren: 0, regionalPricing: null });
              }
              if (msg.type === 'cards_dealt' || msg.type === 'room_created') {
                send(ws, msg);
              } else {
                broadcastToRoom(room.code, msg);
              }
            });
            send(ws, { type: 'session', roomCode: room.code, playerId, resumeToken: getResumeToken(playerId) });
            console.log(name + ' joined room ' + room.code);
          } else {
            messages.forEach(msg => send(ws, msg));
          }
          break;
        }
        case 'set_wallet': {
          const wallet = cleanWallet(message.walletAddress);
          if (!wallet) {
            send(ws, { type: 'error', message: 'That does not look like a valid Solana wallet address.' });
            return;
          }
          if (verifying.has(playerId)) {
            send(ws, { type: 'error', message: 'Your payment is being verified — one moment.' });
            return;
          }
          const walletSignature = (message as { walletSignature?: unknown }).walletSignature;
          // The second check covers Farcaster's wallet, which signs our
          // challenge text as if it were base64 (see farcasterProof.ts).
          if (
            !verifyWalletSignature(wallet, walletChallenge, walletSignature) &&
            !verifyFarcasterBase64Quirk(wallet, walletChallenge, walletSignature)
          ) {
            send(ws, { type: 'error', message: 'Could not verify that you own this wallet. Approve the signature request in your wallet and try again.' });
            return;
          }
          const { room, messages, rejected } = setWallet(playerId, wallet);
          if (rejected) {
            send(ws, { type: 'error', message: rejected });
            return;
          }
          if (room) {
            messages.forEach(msg => broadcastToRoom(room.code, msg));
          }
          break;
        }
        case 'use_free_game': {
          const room = getPlayerRoom(playerId);
          const player = room?.players.get(playerId);
          const userId = userIds.get(playerId);
          if (!referrals || !getConfig().referralEnabled) {
            send(ws, { type: 'entry_fee_rejected', message: 'Free games are not available right now.' });
            return;
          }
          if (!room || !player || !userId || !room.isSolo || isPracticeRoom(room.code)) {
            send(ws, { type: 'entry_fee_rejected', message: 'Sign in and start a solo game to use a free game.' });
            return;
          }
          if (!player.walletAddress) {
            send(ws, { type: 'entry_fee_rejected', message: 'Connect a wallet first: a win is paid to it.' });
            return;
          }
          if (room.phase !== 'waiting' || player.paidEntryFee) {
            send(ws, { type: 'entry_fee_rejected', message: 'You have already entered this game.' });
            return;
          }
          if (verifying.has(playerId)) {
            send(ws, { type: 'entry_fee_rejected', message: 'One moment, still checking.' });
            return;
          }
          verifying.add(playerId);
          const roomCode = room.code;
          referrals
            .useFreeGame(userId)
            .then(ok => {
              if (!ok) {
                send(ws, { type: 'entry_fee_rejected', message: 'You have no free games left.' });
                return;
              }
              const { room: updated, messages } = markFreeEntry(playerId, roomCode, userId);
              if (!updated) {
                // The seat changed meanwhile: give the free game back.
                void referrals.refundFreeGame(userId).catch(err => console.error('[referral] refund failed:', err));
                send(ws, { type: 'entry_fee_rejected', message: 'Could not start the free game. It is still yours.' });
                return;
              }
              console.log('[referral] free game used in ' + roomCode);
              messages.forEach(msg => broadcastToRoom(updated.code, msg));
            })
            .catch(err => {
              console.error('[referral] free game failed:', err instanceof Error ? err.message : err);
              send(ws, { type: 'entry_fee_rejected', message: 'Could not use a free game right now. Try again in a moment.' });
            })
            .finally(() => verifying.delete(playerId));
          break;
        }
        case 'submit_entry_fee': {
          const room = getPlayerRoom(playerId);
          if (!room) {
            send(ws, { type: 'error', message: 'Not in a room' });
            return;
          }
          if (isPracticeRoom(room.code)) {
            send(ws, { type: 'entry_fee_rejected', message: 'This is a free practice game. Sign in to play for OREN.' });
            return;
          }
          const player = room.players.get(playerId);
          if (!player?.walletAddress) {
            send(ws, { type: 'entry_fee_rejected', message: 'Connect a wallet before paying the entry fee' });
            return;
          }
          if (room.phase !== 'waiting') {
            send(ws, { type: 'entry_fee_rejected', message: 'This game has already started.' });
            return;
          }
          if (player.paidEntryFee) {
            send(ws, { type: 'entry_fee_rejected', message: 'You have already paid for this game.' });
            return;
          }
          if (verifying.has(playerId)) {
            send(ws, { type: 'entry_fee_rejected', message: 'Your payment is already being verified — one moment.' });
            return;
          }
          if (typeof message.txSignature !== 'string' || !SIGNATURE_RE.test(message.txSignature)) {
            send(ws, { type: 'entry_fee_rejected', message: 'Invalid transaction signature.' });
            return;
          }
          if (typeof message.bundleId !== 'string') {
            send(ws, { type: 'entry_fee_rejected', message: 'Unknown bundle selected.' });
            return;
          }

          // Verify against THIS room's own bundle snapshot, not the
          // current global config — a room keeps whatever prices were
          // in effect when it was created, even if an admin changes
          // pricing afterward.
          const currency = message.currency === 'SOL' ? 'SOL' : 'OREN';
          verifying.add(playerId);
          processEntryFee(ws, playerId, player.walletAddress, room, message.txSignature, message.bundleId, currency)
            .catch(err => {
              console.error('processEntryFee failed:', err);
              send(ws, { type: 'entry_fee_rejected', message: 'Could not verify payment right now — try again in a moment.' });
            })
            .finally(() => verifying.delete(playerId));
          break;
        }
        case 'remove_player': {
          if (typeof message.playerId !== 'string') {
            send(ws, { type: 'error', message: 'Invalid message format' });
            return;
          }
          const { roomCode, messages } = removePlayer(playerId, message.playerId);
          if (roomCode) {
            messages.forEach(msg => broadcastToRoom(roomCode, msg));
            const targetWs = connections.get(message.playerId);
            if (targetWs) {
              send(targetWs, { type: 'removed_from_room', reason: 'host_removed' });
              targetWs.close();
            }
            connections.delete(message.playerId);
            playerNames.delete(message.playerId);
          } else {
            messages.forEach(msg => send(ws, msg));
          }
          break;
        }
        case 'start_game': {
          const room = getPlayerRoom(playerId);
          if (!room) {
            send(ws, { type: 'error', message: 'Not in a room' });
            return;
          }
          const { room: startedRoom, messages } = startGame(room.code, playerId);
          if (!startedRoom) {
            messages.forEach(msg => send(ws, msg));
            return;
          }
          startedRoom.players.forEach((player, pid) => {
            const playerWs = connections.get(pid);
            if (playerWs) {
              send(playerWs, { type: 'cards_dealt', cards: player.cards });
            }
          });
          broadcastToRoom(startedRoom.code, { type: 'game_starting', countdown: 3 });
          let drawInterval: NodeJS.Timeout;
          // For share cards: NOX bonus hits per player, and the jackpot
          // (announced in the same batch as 'bingo', before 'game_over').
          const noxBonusHits = new Map<string, number>();
          let jackpotOren = 0;
          setTimeout(() => {
            drawInterval = setInterval(() => {
              const result = drawBall(startedRoom.code);
              if (!result.room) {
                clearInterval(drawInterval);
                return;
              }
              result.messages.forEach(msg => {
                broadcastToRoom(startedRoom.code, msg);
                if (msg.type === 'bingo') {
                  // Every winner of a tie is paid their equal share.
                  for (const winnerId of msg.winnerIds) handleWinnerPayout(startedRoom, winnerId);
                  // A practice room holds one player, the guest who started
                  // it. They may have reconnected on a new socket or be away
                  // right now, so look up their connection when delivering.
                  if (guestPrizes && heldGuestPrizes && isPracticeRoom(startedRoom.code) && startedRoom.isSolo) {
                    const roomCode = startedRoom.code;
                    const winnerId = msg.winnerId;
                    void awardGuestPrize(guestPrizes, {
                      roomCode,
                      ip,
                      isRoomOpen: () => getRoom(roomCode) === startedRoom,
                      deliver: (prizeMessage, prizeId) => {
                        heldGuestPrizes.deliver(roomCode, prizeMessage, prizeId, m => {
                          const current = connections.get(winnerId);
                          if (!current || current.readyState !== WebSocket.OPEN) return false;
                          send(current, m);
                          return true;
                        });
                      },
                    });
                  }
                }
                // jackpot_won is pushed right alongside 'bingo' by
                // drawBall when the slim random chance hits — this is
                // a SEPARATE transfer from the normal prize above,
                // never a replacement for it.
                if (msg.type === 'jackpot_won') {
                  handleJackpotPayout(startedRoom, msg.winnerId, msg.amount);
                  jackpotOren = msg.amount;
                }
                if (msg.type === 'nox_bonus') {
                  noxBonusHits.set(msg.winnerId, (noxBonusHits.get(msg.winnerId) ?? 0) + 1);
                }
                // Game finished normally: every signed-in player who
                // took part gets a game played, and the winner a win.
                // (Winnings are added separately, once the prize
                // transfer actually succeeds.)
                if (msg.type === 'game_over') {
                  const winnerIds = msg.winnerIds ?? (msg.winnerId ? [msg.winnerId] : []);
                  // Free games don't count on the leaderboard.
                  if (!isPracticeRoom(startedRoom.code)) {
                    startedRoom.players.forEach((_p, pid) => {
                      const uid = userIds.get(pid);
                      if (uid) void recordGameResult(uid, 1, winnerIds.includes(pid) ? 1 : 0, 0);
                    });
                  }
                  recordShareResults(startedRoom, winnerIds, noxBonusHits, jackpotOren);
                  // Count every finished game, free guest games included.
                  void recordGame(gameLogRow(startedRoom, isPracticeRoom(startedRoom.code), pid => userIds.has(pid), winnerIds));
                }
              });
              if (result.room.phase === 'finished') {
                clearInterval(drawInterval);
              }
            }, 3000);
          }, 3000);
          console.log('Game started in room ' + startedRoom.code);
          break;
        }
        case 'leave_room': {
          const { roomCode, messages } = leaveRoom(playerId);
          if (roomCode) {
            messages.forEach(msg => broadcastToRoom(roomCode, msg));
          }
          connections.delete(playerId);
          playerNames.delete(playerId);
          console.log('Player left: ' + playerId);
          break;
        }
      }
    } catch (err) {
      console.error('Error handling message:', err);
      send(ws, { type: 'error', message: 'Invalid message format' });
    }
  });
  ws.on('close', () => {
    const left = connectionsPerIp.get(ip) ?? 1;
    if (left <= 1) connectionsPerIp.delete(ip);
    else connectionsPerIp.set(ip, left - 1);

    // This connection was replaced by a resumed one, or the player already
    // left: the seat belongs to someone else's connection now (or to no
    // one), so leave it alone.
    if (connections.get(playerId) !== ws) {
      if (!connections.has(playerId) && !getPlayerRoom(playerId)) {
        playerNames.delete(playerId);
        userIds.delete(playerId);
        verifying.delete(playerId);
      }
      return;
    }

    connections.delete(playerId);
    // Hold the seat instead of removing the player (see RoomManager).
    const { roomCode, messages } = markDisconnected(playerId);
    if (roomCode) {
      messages.forEach(msg => broadcastToRoom(roomCode, msg));
      console.log('Player disconnected, seat held: ' + playerId + ' in ' + roomCode);
    } else {
      playerNames.delete(playerId);
      userIds.delete(playerId);
      verifying.delete(playerId);
      console.log('Player disconnected: ' + playerId);
    }
  });
});

// Load the admin-editable config before accepting any connections, so
// the very first room created uses real settings, not defaults.
loadConfigFromDb()
  .catch((err: unknown) => console.error('Failed to load game config, using defaults:', err))
  .finally(() => {
    server.listen(PORT, () => {
      console.log('NoxBingo server running on port ' + PORT);
      console.log('Features: practice-games, wallet-proof');
      console.log('Treasury pubkey: ' + TREASURY_PUBLIC_KEY);
      if (guestPrizes) {
        console.log('Guest prizes ON: ' + singleCardSoloPrize(getConfig()) + ' OREN per win, held ' + guestPrizeSettings.ttlHours + 'h, budget ' + guestPrizeSettings.dailyBudgetOren + ' OREN/day');
        if (TRUST_PROXY_HOPS === 0) {
          console.warn('[guest-prize] TRUST_PROXY_HOPS is 0. Behind a proxy every guest looks like the proxy address, which breaks the per-IP prize and game limits.');
        }
      }
    });
  });
