import './setupEnv';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import {
  createRoom,
  joinRoom,
  setWallet,
  markEntryFeePaid,
  startGame,
  drawBall,
  getPayoutAmount,
  orenEquivalent,
  treasuryShareOren,
  OREN_ENTRY_BURN_SHARE,
} from '../src/RoomManager';
import { soloReturnProblems, soloReturnRate } from '../src/winOdds';
import { getConfig } from '../src/gameConfig';
import { recordSolQuote, minLamportsForPayment, clearSolQuotes } from '../src/solQuotes';
import { BingoCard, Room } from '../src/types';

function wallet() {
  return 'W' + randomUUID().replace(/-/g, '');
}

// Two paid players in a multiplayer room, one paying OREN and one SOL.
function paidMultiplayerRoom() {
  const host = randomUUID();
  const guest = randomUUID();
  const { room } = createRoom(host, 'Host', null, 6, false);
  joinRoom(room.code, guest, 'Guest');
  const hostWallet = wallet();
  const guestWallet = wallet();
  setWallet(host, hostWallet);
  setWallet(guest, guestWallet);
  markEntryFeePaid(host, 'single', 'OREN', room.code, hostWallet);
  markEntryFeePaid(guest, 'single', 'SOL', room.code, guestWallet);
  return { room, host, guest };
}

// A card whose top row is `numbers` (centre stays free).
function cardWithTopRow(numbers: number[]): BingoCard {
  const grid = Array.from({ length: 5 }, (_r, row) =>
    Array.from({ length: 5 }, (_c, col) => {
      const isFreeSpace = row === 2 && col === 2;
      const value = row === 0 ? numbers[col] : isFreeSpace ? ('FREE' as const) : 0;
      return { value, marked: isFreeSpace, isFreeSpace };
    })
  );
  return { id: 'card-0', grid, noxCell: { row: 4, col: 4 }, noxHit: false } as BingoCard;
}

describe('multiplayer pot', () => {
  it('only counts what the treasury received: OREN entries after the burn, SOL entries in full', () => {
    const { room, host } = paidMultiplayerRoom();
    startGame(room.code, host);
    const stake = orenEquivalent(room, room.bundles.find(b => b.id === 'single')!);
    const received = stake * (1 - OREN_ENTRY_BURN_SHARE) + stake;
    assert.ok(Math.abs((room.potOren ?? 0) - received) < 1e-9);
    assert.ok(Math.abs(getPayoutAmount(room, host) - received * (1 - room.rakePercent)) < 1e-9);
  });

  it('never pays out more than the treasury received for the pot', () => {
    const { room, host } = paidMultiplayerRoom();
    startGame(room.code, host);
    const received = Array.from(room.players.values()).reduce((s, p) => s + treasuryShareOren(p), 0);
    assert.ok(getPayoutAmount(room, host) <= received);
  });
});

describe('ties', () => {
  it('draws the winner at random when two players complete a line on the same ball', () => {
    const wins = new Map<string, number>();
    for (let i = 0; i < 200; i++) {
      const { room, host, guest } = paidMultiplayerRoom();
      startGame(room.code, host);
      const r = room as Room;
      // Both players' top rows are 1-5 (centre free), so ball 5 completes both.
      r.players.get(host)!.cards = [cardWithTopRow([1, 2, 3, 4, 5])];
      r.players.get(guest)!.cards = [cardWithTopRow([1, 2, 3, 4, 5])];
      r.drawSequence = [1, 2, 3, 4, 5, ...Array.from({ length: 70 }, (_v, k) => k + 6)];
      let winner: string | null = null;
      for (let b = 0; b < 5 && !winner; b++) {
        const { messages } = drawBall(room.code);
        const bingo = messages.find(m => m.type === 'bingo') as { winnerId: string } | undefined;
        if (bingo) winner = bingo.winnerId;
      }
      assert.ok(winner === host || winner === guest);
      const who = winner === host ? 'host' : 'guest';
      wins.set(who, (wins.get(who) ?? 0) + 1);
    }
    // With a fair coin, either side winning fewer than 60 of 200 is ~1 in 10^8.
    assert.ok((wins.get('host') ?? 0) > 60, 'host won ' + wins.get('host'));
    assert.ok((wins.get('guest') ?? 0) > 60, 'guest won ' + wins.get('guest'));
  });
});

describe('solo return limit', () => {
  it('passes the default multipliers at 80%', () => {
    assert.deepEqual(soloReturnProblems({ ...getConfig(), jackpotEnabled: false }, 0.8), []);
  });

  it('counts the jackpot as part of what players get back', () => {
    const cfg = { ...getConfig(), orenToGbpRate: 1.5, jackpotEnabled: true, jackpotAmountOren: 5000, jackpotOddsOneIn: 500 };
    const triple = cfg.bundles.find(b => b.id === 'triple')!;
    const rate = soloReturnRate(cfg, triple)!;
    // 12.6% x 6 = 75.8% prize, plus 12.6% x 10 OREN / 6 OREN stake = 21% jackpot.
    assert.ok(rate > 0.95 && rate < 1, 'rate ' + rate);
    assert.ok(soloReturnProblems(cfg, 0.8).some(p => p.includes('3 Cards')));
  });
});

describe('SOL payment check', () => {
  beforeEach(() => clearSolQuotes());

  const usdt = 4.445; // a £3.50 ticket at 1.27
  const now = () => Math.floor(Date.now() / 1000);

  it('expects the amount the player was quoted, with only rounding slack', () => {
    recordSolQuote(100, Date.now() - 30_000);
    const min = minLamportsForPayment(usdt, now(), 100)!;
    const quoted = Math.round((usdt / 100) * 1e9);
    assert.ok(quoted >= min);
    assert.ok(quoted - min <= 1_001);
    // 2% short, which the old check accepted, is now refused.
    assert.ok(Math.round(quoted * 0.98) < min);
  });

  it('accepts an honest payment if the price moved after the quote', () => {
    recordSolQuote(100, Date.now() - 60_000);
    recordSolQuote(103, Date.now() - 5_000); // SOL rose: fewer lamports needed
    const min = minLamportsForPayment(usdt, now(), 103)!;
    assert.ok(Math.round((usdt / 100) * 1e9) >= min);
  });

  it('ignores quotes from long before the payment', () => {
    recordSolQuote(150, Date.now() - 30 * 60_000);
    recordSolQuote(100, Date.now() - 10_000);
    const min = minLamportsForPayment(usdt, now(), 100)!;
    assert.ok(min > Math.round((usdt / 150) * 1e9));
  });

  it('falls back to the live price minus 1% when no quote is on record', () => {
    const min = minLamportsForPayment(usdt, now(), 100)!;
    assert.equal(min, Math.round((usdt / 100) * 0.99 * 1e9));
    assert.equal(minLamportsForPayment(usdt, now(), null), null);
  });
});
