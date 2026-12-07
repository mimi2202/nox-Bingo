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
