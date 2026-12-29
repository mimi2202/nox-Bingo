import './setupEnv';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { createRoom, joinRoom, setWallet, markEntryFeePaid, markPracticeRoom } from '../src/RoomManager';
import { gameLogRow } from '../src/gameLog';

describe('game log', () => {
  it('counts a free guest game', () => {
    const pid = randomUUID();
    const { room } = createRoom(pid, 'Guest', null, 1, true);
    markPracticeRoom(room);
    const row = gameLogRow(room, true, () => false, []);
    assert.equal(row.kind, 'free');
    assert.equal(row.players, 1);
    assert.equal(row.guest_players, 1);
    assert.equal(row.signed_in_players, 0);
    assert.equal(row.winners, 0);
  });

  it('counts players, entries by currency and winners in a multiplayer game', () => {
    const host = randomUUID();
    const guest = randomUUID();
    const { room } = createRoom(host, 'Host', null, 6, false);
    joinRoom(room.code, guest, 'Guest');
    const w1 = 'W' + randomUUID().replace(/-/g, '');
    const w2 = 'W' + randomUUID().replace(/-/g, '');
    setWallet(host, w1);
    setWallet(guest, w2);
    markEntryFeePaid(host, 'single', 'OREN', room.code, w1);
    markEntryFeePaid(guest, 'single', 'SOL', room.code, w2);
    const row = gameLogRow(room, false, id => id === host, [host]);
    assert.equal(row.kind, 'multiplayer');
    assert.equal(row.players, 2);
    assert.equal(row.signed_in_players, 1);
    assert.equal(row.guest_players, 1);
    assert.equal(row.oren_entries, 1);
    assert.equal(row.sol_entries, 1);
    assert.equal(row.winners, 1);
  });
});

describe('free multiplayer room', () => {
  it('starts with guests and no wallets, deals one card each and pays nothing', async () => {
    const { startGame, getPayoutAmount, isPracticeRoom, markFreeMultiplayerRoom } = await import('../src/RoomManager');
    const host = randomUUID();
    const a = randomUUID();
    const b = randomUUID();
    const { room } = createRoom(host, 'Host', null, 6, false);
    markFreeMultiplayerRoom(room);
    assert.equal(isPracticeRoom(room.code), true);
    assert.equal(joinRoom(room.code, a, 'A').room?.code, room.code);
    assert.equal(joinRoom(room.code, b, 'B').room?.code, room.code);
    const started = startGame(room.code, host);
    assert.ok(started.room, JSON.stringify(started.messages));
    for (const p of started.room.players.values()) assert.equal(p.cards.length, 1);
    assert.equal(getPayoutAmount(started.room, host), 0);
  });
});
