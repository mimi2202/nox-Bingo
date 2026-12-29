// Card generation
export function generateColumn(min: number, max: number, count: number): number[] {
  const numbers: number[] = [];
  for (let i = min; i <= max; i++) numbers.push(i);
  return shuffle(numbers).slice(0, count);
}

export function shuffle<T>(array: T[]): T[] {
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export interface BingoCell {
  value: number | 'FREE';
  marked: boolean;
  isFreeSpace: boolean;
}

export interface BingoCard {
  id: string;
  grid: BingoCell[][];
  noxCell: { row: number; col: number } | null;
  noxHit: boolean;
}

export interface Player {
  id: string;
  name: string;
  cards: BingoCard[];
  connected: boolean;
  // Connected Solana wallet — where prize payouts get sent, and where
  // the entry fee payment must come from.
  walletAddress: string | null;
  // True only once the server has independently verified this
  // player's bundle payment on-chain — never set from a client's say-so.
  paidEntryFee: boolean;
  // Which bundle they paid for, and how many cards that entitles them
  // to. Both are derived server-side from the verified bundleId at
  // payment time — never trust a client-supplied cardCount directly.
  bundleId: string | null;
  cardCount: number;
  // OREN-EQUIVALENT value of their stake, always computed from the
  // bundle's GBP price divided by the room's OREN rate — the same
  // number regardless of which currency they actually paid in. This
  // is what makes multiplayer pot math and solo payout math work
  // identically whether someone paid in OREN or in SOL.
  amountPaidOren: number;
  // Which currency they actually signed a transaction in — for
  // record-keeping only, doesn't affect payout math. 'FREE' is a free
  // game earned through referrals (nothing paid in).
  paymentCurrency: 'OREN' | 'SOL' | 'FREE' | null;
  // Regional price for this player, decided by the server when they
  // joined: 1 = normal price, below 1 = discount (e.g. Nigeria). Their
  // bundle prices, payment check and stake all use it.
  priceMultiplier?: number;
  // The account a referral free game was taken from (given back if the
  // player leaves before the game starts).
  freeGameUserId?: string;
}

export interface CardBundle {
  id: string;
  cardCount: number;
  // The real price, in GBP. OREN's own value floats until it's
  // actually circulating, so GBP — not a token amount — is the
  // source of truth here. OREN and SOL prices are both derived from
  // this at payment time.
  priceGBP: number;
  label: string;
}

// Everything the admin dashboard can edit. A room snapshots this at
// creation time (see RoomManager.createRoom) — later admin changes
// only affect rooms created after the change, never ones in progress.
export interface GameConfig {
  ballCap: number;
  rakePercent: number;
  bundles: CardBundle[];
  soloMultipliers: Record<string, number>;
  noxBonusDisplay: number;
  // How much one OREN is worth, in GBP. OREN payments convert
  // directly through this rate. Admin-set because OREN has no real
  // market price yet.
  orenToGbpRate: number;
  // How many USDT one GBP is worth. Used only as a bridge for SOL
  // pricing — a bundle's GBP price times this gives its USDT price,
  // which then divides by the live SOL/USD price (from Pyth) to get
  // the actual SOL amount to charge. Fixed/admin-set rather than a
  // second live feed, to keep this simple — update it manually if it
  // drifts too far from the real rate.
  gbpToUsdtRate: number;
  // Whether the jackpot feature is active at all. A kill switch the
  // admin can flip off instantly without touching odds or amount.
  jackpotEnabled: boolean;
  // Fixed OREN amount paid out on top of a winner's normal payout
  // when the jackpot hits. This is a flat treasury allocation — it
  // does NOT grow from the rake, and does NOT reset after a win. The
  // admin tops it up or changes it manually whenever they like.
  jackpotAmountOren: number;
  // The jackpot is a 1-in-N chance, rolled once per completed game
  // that actually has a bingo winner (not on every ball, not on
  // games that time out with no winner). Deliberately NOT sent to
  // the client — only the jackpot amount is shown to players, never
  // the odds, so the number stays a hook rather than a known-bad bet.
  jackpotOddsOneIn: number;
  // Regional pricing for players confirmed to be in Nigeria (see geo.ts).
  nigeriaPricingEnabled: boolean;
  // Percent off every bundle, e.g. 36.67 turns a 3 EUR card into 1.90 EUR.
  nigeriaDiscountPercent: number;
  // Refuse the discount to VPN / proxy / data-centre connections.
  nigeriaVpnCheck: boolean;
  // Also require the device's time zone to be Nigeria's.
  nigeriaTimeZoneCheck: boolean;
  // Referrals: each friend who signs up through a player's link and
  // plays a paid game earns that player the rewards below, for their
  // first referralMaxRewarded friends only.
  referralEnabled: boolean;
  referralMaxRewarded: number;
  referralRewardNox: number;
  // Free 1-card solo games with normal paid odds and real prizes.
  referralRewardFreeGames: number;
  // Free multiplayer rooms (guests and signed-in players, no prizes).
  freeMultiplayerEnabled: boolean;
}

export interface Room {
  code: string;
  hostId: string;
  maxPlayers: number;
  // A solo room has exactly one player, connects a wallet and pays
  // for a bundle same as multiplayer, but the payout on a win is a
  // fixed multiplier of their own stake instead of a shared pot split.
  isSolo: boolean;
  // Config snapshot, captured once at room creation — see GameConfig.
  ballCap: number;
  rakePercent: number;
  bundles: CardBundle[];
  soloMultipliers: Record<string, number>;
  noxBonusDisplay: number;
  orenToGbpRate: number;
  gbpToUsdtRate: number;
  jackpotEnabled: boolean;
  jackpotAmountOren: number;
  jackpotOddsOneIn: number;
  // Total stakes paid in, fixed at the moment the game starts so players
  // who drop out mid-game don't shrink the pot.
  potOren?: number;
  players: Map<string, Player>;
  drawSequence: number[];
  currentDrawIndex: number;
  phase: 'waiting' | 'countdown' | 'playing' | 'finished';
  winningPlayerId: string | null;
  // Everyone who completed a line on the winning ball; they share the prize.
  winnerIds?: string[];
  bonusWinnerId: string | null;
  createdAt: number;
}

export type ServerMessage =
  | {
      type: 'room_created';
      roomCode: string;
      playerId: string;
      hostId?: string;
      maxPlayers?: number;
      noxBonusDisplay?: number;
      orenToGbpRate?: number;
      gbpToUsdtRate?: number;
      bundles?: CardBundle[];
      // Shown to players as a hook ("Jackpot: 5,000 OREN!") — odds are
      // deliberately never sent to the client.
      jackpotEnabled?: boolean;
      jackpotAmountOren?: number;
      // Set when this player gets a regional price (bundles are already
      // discounted for them).
      regionalPricing?: 'NG' | null;
    }
  | { type: 'player_joined'; playerId: string; playerName: string; playerCount: number }
  | { type: 'player_left'; playerId: string; playerName: string; playerCount: number }
  | { type: 'game_starting'; countdown: number }
  | { type: 'cards_dealt'; cards: BingoCard[] }
  | { type: 'ball_drawn'; ball: number; letter: string; index: number }
  // winnerId/winnerName/cardIndex describe the first winner (winnerName
  // joins every winner's name). winnerIds/cardIndexes list all winners of
  // a tie, who share the prize equally.
  | { type: 'bingo'; winnerId: string; winnerName: string; cardIndex: number; winnerIds: string[]; cardIndexes: Record<string, number> }
  | { type: 'nox_bonus'; winnerId: string; winnerName: string; cardIndex: number }
  | { type: 'game_over'; winnerId: string | null; winnerName: string | null; winnerIds?: string[] }
  // Sent once the server has actually sent OREN to the winner's wallet.
  | { type: 'payout_sent'; winnerId: string; txSignature: string; amount: number }
  | { type: 'payout_error'; message: string }
  // Rolled server-side the moment a bingo winner is determined (see
  // RoomManager.drawBall). Sent alongside 'bingo' as a heads-up to all
  // clients that this game hit the jackpot — the actual OREN transfer
  // and its confirmation arrives separately as 'jackpot_paid' once the
  // on-chain transfer lands, same pattern as payout_sent.
  | { type: 'jackpot_won'; winnerId: string; winnerName: string; amount: number }
  | { type: 'jackpot_paid'; winnerId: string; txSignature: string; amount: number }
  | { type: 'jackpot_payout_error'; message: string }
  | { type: 'entry_fee_confirmed'; playerId: string; cardCount: number }
  | { type: 'entry_fee_rejected'; message: string }
  | { type: 'removed_from_room'; reason: 'wallet_timeout' | 'fee_timeout' | 'host_removed' }
  | { type: 'error'; message: string }
  | { type: 'wallet_challenge'; message: string }
  // Sent only to a guest who won a free game. claimToken is a secret: it is
  // their only way to claim the prize and must never be logged.
  | { type: 'guest_prize'; claimToken: string; amountOren: number; expiresAt: string }
  | { type: 'guest_prize_unavailable'; reason: 'limit_reached' | 'daily_budget' | 'disabled' }
  | {
      type: 'players_update';
      players: {
        id: string;
        name: string;
        walletAddress: string | null;
        paidEntryFee: boolean;
        bundleId: string | null;
        cardCount: number;
      }[];
      hostId?: string | null;
      maxPlayers: number;
    };

export type ClientMessage =
  // free: a free multiplayer room (no entry fee, no prizes).
  | { type: 'create_room'; playerName: string; walletAddress?: string; maxPlayers?: number; isSolo?: boolean; timeZone?: string; free?: boolean }
  // free: joining from the free-room form, which only joins free rooms.
  | { type: 'join_room'; roomCode: string; playerName: string; walletAddress?: string; timeZone?: string; free?: boolean }
  // Starts a solo game with a referral free game instead of a payment.
  | { type: 'use_free_game' }
  | { type: 'set_wallet'; walletAddress: string; walletSignature?: string }
  // currency tells the server which verification path to use — OREN
  // (SPL token transfer) or SOL (native transfer, converted through
  // the live SOL/USD price at the moment of verification).
  | { type: 'submit_entry_fee'; txSignature: string; bundleId: string; currency: 'OREN' | 'SOL' }
  | { type: 'remove_player'; playerId: string }
  | { type: 'start_game' }
  | { type: 'claim_bingo'; cardIndex: number }
  | { type: 'leave_room' };