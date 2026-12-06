/**
 * SOL price quotes served to players by GET /sol-price, kept so a SOL
 * entry payment can be checked against the quote the player saw.
 */

// Every SOL price this server has quoted to players, so a SOL payment is
// checked against the quote the player saw when they paid, instead of
// accepting any payment up to 2% short of the price at verification
// time (which let every player underpay by 2%).
const solQuotes: { price: number; at: number }[] = [];
const SOL_QUOTE_HISTORY_MS = 2 * 60 * 60 * 1000;
// A payment matches quotes served this long before its block time. Players
// have 90 seconds to pay once in a room, so this is plenty.
const SOL_QUOTE_WINDOW_MS = 10 * 60 * 1000;
// Covers the website rounding the SOL amount to whole lamports.
const SOL_ROUNDING_LAMPORTS = 1_000;
// Only when no quote is on record (e.g. the server restarted after the
// player was quoted): accept up to this much below the live price.
const SOL_FALLBACK_TOLERANCE = 0.01;

export function recordSolQuote(price: number, at: number) {
  solQuotes.push({ price, at });
  const cutoff = Date.now() - SOL_QUOTE_HISTORY_MS;
  while (solQuotes.length > 0 && (solQuotes[0].at < cutoff || solQuotes.length > 5000)) solQuotes.shift();
}

// The smallest SOL amount (in lamports) a genuine quote could have asked
// for a payment made at blockTime (seconds): the highest SOL price quoted
// shortly before it.
export function minLamportsForPayment(expectedUsdt: number, blockTime: number, livePrice: number | null): number | null {
  const paidAt = blockTime * 1000;
  let best = 0;
  for (const q of solQuotes) {
    if (q.at >= paidAt - SOL_QUOTE_WINDOW_MS && q.at <= paidAt + 30_000 && q.price > best) best = q.price;
  }
  if (best > 0) return Math.max(0, Math.floor((expectedUsdt / best) * 1e9) - SOL_ROUNDING_LAMPORTS);
  if (livePrice === null) return null;
  return Math.round((expectedUsdt / livePrice) * (1 - SOL_FALLBACK_TOLERANCE) * 1e9);
}

/** For tests only. */
export function clearSolQuotes() {
  solQuotes.length = 0;
}
