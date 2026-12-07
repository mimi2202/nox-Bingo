import { createClient } from '@supabase/supabase-js';
import { Room } from './types';

/**
 * Game counts for the admin dashboard: one row per finished game,
 * free guest games included (the leaderboard only counts signed-in
 * players). Best-effort: a failure is logged and never affects a game.
 */

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabase = url && key ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }) : null;

export type GameKind = 'free' | 'solo' | 'multiplayer';

export interface GameLogRow {
  room_code: string;
  kind: GameKind;
  players: number;
  signed_in_players: number;
  guest_players: number;
  oren_entries: number;
  sol_entries: number;
  winners: number;
  balls_drawn: number;
}

export function gameLogRow(room: Room, isFree: boolean, isSignedIn: (playerId: string) => boolean, winnerIds: string[]): GameLogRow {
  const players = Array.from(room.players.values());
  const signedIn = players.filter(p => isSignedIn(p.id)).length;
  return {
    room_code: room.code,
    kind: isFree ? 'free' : room.isSolo ? 'solo' : 'multiplayer',
    players: players.length,
    signed_in_players: signedIn,
    guest_players: players.length - signedIn,
    oren_entries: players.filter(p => p.paidEntryFee && p.paymentCurrency === 'OREN').length,
    sol_entries: players.filter(p => p.paidEntryFee && p.paymentCurrency === 'SOL').length,
    winners: winnerIds.length,
    balls_drawn: room.currentDrawIndex,
  };
}

export async function recordGame(row: GameLogRow): Promise<void> {
  if (!supabase) return;
  try {
    const { error } = await supabase.from('game_log').insert(row);
    if (error) console.error('[games] insert failed (is the game_log table created?):', error.message);
  } catch (err) {
    console.error('[games] insert threw:', err);
  }
}

export async function gameStats(): Promise<unknown | null> {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase.rpc('game_log_stats');
    if (error) {
      console.error('[games] stats failed (is the game_log migration applied?):', error.message);
      return null;
    }
    return data;
  } catch (err) {
    console.error('[games] stats threw:', err);
    return null;
  }
}
