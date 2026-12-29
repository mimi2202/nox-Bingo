import { createClient } from '@supabase/supabase-js';
import { GameConfig, CardBundle } from './types';

const DEFAULT_CONFIG: GameConfig = {
  ballCap: 25,
  rakePercent: 0.15,
  bundles: [
    { id: 'single', cardCount: 1, priceGBP: 3.5, label: '1 Card' },
    { id: 'triple', cardCount: 3, priceGBP: 9, label: '3 Cards' },
    { id: 'five', cardCount: 5, priceGBP: 13, label: '5 Cards' },
  ],
  soloMultipliers: { single: 15, triple: 6, five: 3.5 },
  noxBonusDisplay: 25,
  orenToGbpRate: 1.5,
  // Placeholder — set the real current GBP/USDT rate in the admin
  // dashboard before relying on this for real SOL payments.
  gbpToUsdtRate: 1.27,
  // Jackpot defaults — deliberately conservative starting values.
  // Admin should tune jackpotAmountOren and jackpotOddsOneIn from the
  // dashboard once live; these are just safe placeholders so the
  // feature doesn't accidentally pay out an unreasonable sum if
  // someone forgets to configure it before enabling.
  jackpotEnabled: false,
  jackpotAmountOren: 5000,
  jackpotOddsOneIn: 500,
  // Nigeria: 1.90 EUR instead of 3 EUR for one card, same cut on every bundle.
  nigeriaPricingEnabled: true,
  nigeriaDiscountPercent: 36.67,
  nigeriaVpnCheck: true,
  nigeriaTimeZoneCheck: true,
  referralEnabled: true,
  referralMaxRewarded: 5,
  referralRewardNox: 250,
  referralRewardFreeGames: 1,
  freeMultiplayerEnabled: true,
};

function loadSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error(
      'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set for the admin config store. ' +
        'Use the service role key (not the anon key) — the server needs to read/write ' +
        'game_config directly, bypassing row-level security.'
    );
  }
  return createClient(url, key);
}

const supabase = loadSupabase();

// In-memory copy new rooms read from — updated immediately on a
// successful admin save, and loaded fresh once at server startup.
let currentConfig: GameConfig = DEFAULT_CONFIG;

export function getConfig(): GameConfig {
  return currentConfig;
}

export async function loadConfigFromDb(): Promise<void> {
  const { data, error } = await supabase.from('game_config').select('data').eq('id', 1).single();

  if (error || !data) {
    console.warn('No game_config row found, seeding defaults:', error?.message);
    await supabase.from('game_config').upsert({ id: 1, data: DEFAULT_CONFIG });
    currentConfig = DEFAULT_CONFIG;
    return;
  }

  const stored = data.data as Partial<GameConfig>;
  const merged: GameConfig = { ...DEFAULT_CONFIG, ...stored };

  // A stored row from before a schema change (e.g. bundles.priceOren
  // instead of bundles.priceGBP) can otherwise silently overwrite a
  // perfectly good code default with stale data that merely happens
  // to be shaped closely enough to not throw — exactly what happened
  // when the GBP pricing migration shipped. Validate the bundles
  // specifically before trusting them; fall back to the code default
  // and re-persist it if they don't hold up, rather than serving
  // broken config indefinitely until someone notices.
  try {
    merged.bundles = validateBundles(merged.bundles);
  } catch (err) {
    console.warn('Stored bundles failed validation, falling back to defaults:', err);
    merged.bundles = DEFAULT_CONFIG.bundles;
    await supabase.from('game_config').upsert({ id: 1, data: merged, updated_at: new Date().toISOString() });
  }

  // Same self-healing treatment for the jackpot fields — a row saved
  // before this feature existed won't have them at all (handled fine
  // by the DEFAULT_CONFIG spread above), but a corrupted or
  // out-of-range stored value should fall back rather than silently
  // let something like a negative jackpot amount or a 1-in-0 odds
  // value through.
  try {
    merged.jackpotAmountOren = validateJackpotAmount(merged.jackpotAmountOren);
    merged.jackpotOddsOneIn = validateJackpotOdds(merged.jackpotOddsOneIn);
    merged.jackpotEnabled = Boolean(merged.jackpotEnabled);
  } catch (err) {
    console.warn('Stored jackpot config failed validation, falling back to defaults:', err);
    merged.jackpotEnabled = DEFAULT_CONFIG.jackpotEnabled;
    merged.jackpotAmountOren = DEFAULT_CONFIG.jackpotAmountOren;
    merged.jackpotOddsOneIn = DEFAULT_CONFIG.jackpotOddsOneIn;
    await supabase.from('game_config').upsert({ id: 1, data: merged, updated_at: new Date().toISOString() });
  }

  currentConfig = merged;
  console.log('Game config loaded:', JSON.stringify(currentConfig));
}

function validateBundles(bundles: unknown): CardBundle[] {
  if (!Array.isArray(bundles) || bundles.length === 0) {
    throw new Error('bundles must be a non-empty array');
  }
  return bundles.map((b, i) => {
    if (typeof b.id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(b.id) || ['__proto__', 'constructor', 'prototype'].includes(b.id)) {
      throw new Error(`bundle[${i}].id must be 1-32 letters, numbers, - or _`);
    }
    if (bundles.findIndex((o: any) => o && o.id === b.id) !== i) {
      throw new Error(`bundle[${i}].id "${b.id}" is used more than once`);
    }
    const cardCount = Math.round(Number(b.cardCount));
    const priceGBP = Number(b.priceGBP);
    if (!Number.isFinite(cardCount) || cardCount < 1 || cardCount > 20) {
      throw new Error(`bundle[${i}].cardCount must be between 1 and 20`);
    }
    if (!Number.isFinite(priceGBP) || priceGBP <= 0 || priceGBP > 100000) {
      throw new Error(`bundle[${i}].priceGBP must be a positive number`);
    }
    return {
      id: b.id,
      cardCount,
      priceGBP,
      label: typeof b.label === 'string' && b.label.trim() ? b.label.trim().slice(0, 40) : `${cardCount} Card${cardCount === 1 ? '' : 's'}`,
    };
  });
}

function validateSoloMultipliers(multipliers: unknown, bundles: CardBundle[]): Record<string, number> {
  if (typeof multipliers !== 'object' || multipliers === null) {
    throw new Error('soloMultipliers must be an object');
  }
  const result: Record<string, number> = {};
  for (const bundle of bundles) {
    const raw = (multipliers as Record<string, unknown>)[bundle.id];
    // Strings from an admin form are fine; the profitability guard runs
    // on this converted, validated value.
    const value = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
    if (!Number.isFinite(value) || value <= 0 || value > 1000) {
      throw new Error(`soloMultipliers.${bundle.id} must be a positive number`);
    }
    result[bundle.id] = value;
  }
  return result;
}

function numberInRange(raw: unknown, min: number, max: number, name: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

function validateJackpotAmount(amount: unknown): number {
  const value = Number(amount);
  if (!Number.isFinite(value) || value < 0 || value > 10_000_000) {
    throw new Error('jackpotAmountOren must be between 0 and 10,000,000');
  }
  return value;
}

function validateJackpotOdds(odds: unknown): number {
  const value = Math.round(Number(odds));
  if (!Number.isFinite(value) || value < 2 || value > 1_000_000) {
    throw new Error('jackpotOddsOneIn must be between 2 and 1,000,000');
  }
  return value;
}

/**
 * Validates and persists a partial config update, then updates the
 * in-memory copy immediately so it's visible right away — but only
 * rooms created after this point ever see it (see Room's config
 * snapshot fields in types.ts).
 */
export function buildNextConfig(partial: Partial<GameConfig>): GameConfig {
  const next: GameConfig = { ...currentConfig };

  if (partial.ballCap !== undefined) {
    const ballCap = Math.round(Number(partial.ballCap));
    if (!Number.isFinite(ballCap) || ballCap < 5 || ballCap > 75) {
      throw new Error('ballCap must be between 5 and 75');
    }
    next.ballCap = ballCap;
  }

  if (partial.rakePercent !== undefined) {
    const rakePercent = Number(partial.rakePercent);
    if (!Number.isFinite(rakePercent) || rakePercent < 0 || rakePercent > 0.9) {
      throw new Error('rakePercent must be between 0 and 0.9 (i.e. 0% to 90%)');
    }
    next.rakePercent = rakePercent;
  }

  if (partial.bundles !== undefined) {
    next.bundles = validateBundles(partial.bundles);
  }

  if (partial.soloMultipliers !== undefined) {
    next.soloMultipliers = validateSoloMultipliers(partial.soloMultipliers, next.bundles);
  } else if (partial.bundles !== undefined) {
    // Bundles changed but multipliers weren't explicitly sent — make
    // sure every bundle still has a multiplier, defaulting new ones.
    const merged: Record<string, number> = {};
    for (const bundle of next.bundles) {
      merged[bundle.id] = next.soloMultipliers[bundle.id] ?? 3.5;
    }
    next.soloMultipliers = merged;
  }

  if (partial.noxBonusDisplay !== undefined) {
    const noxBonusDisplay = Number(partial.noxBonusDisplay);
    if (!Number.isFinite(noxBonusDisplay) || noxBonusDisplay < 0 || noxBonusDisplay > 100000) {
      throw new Error('noxBonusDisplay must be a non-negative number');
    }
    next.noxBonusDisplay = noxBonusDisplay;
  }

  if (partial.orenToGbpRate !== undefined) {
    const orenToGbpRate = Number(partial.orenToGbpRate);
    if (!Number.isFinite(orenToGbpRate) || orenToGbpRate <= 0 || orenToGbpRate > 100000) {
      throw new Error('orenToGbpRate must be a positive number');
    }
    next.orenToGbpRate = orenToGbpRate;
  }

  if (partial.gbpToUsdtRate !== undefined) {
    const gbpToUsdtRate = Number(partial.gbpToUsdtRate);
    if (!Number.isFinite(gbpToUsdtRate) || gbpToUsdtRate <= 0 || gbpToUsdtRate > 1000) {
      throw new Error('gbpToUsdtRate must be a positive number');
    }
    next.gbpToUsdtRate = gbpToUsdtRate;
  }

  if (partial.jackpotEnabled !== undefined) {
    next.jackpotEnabled = Boolean(partial.jackpotEnabled);
  }

  if (partial.jackpotAmountOren !== undefined) {
    next.jackpotAmountOren = validateJackpotAmount(partial.jackpotAmountOren);
  }

  if (partial.jackpotOddsOneIn !== undefined) {
    next.jackpotOddsOneIn = validateJackpotOdds(partial.jackpotOddsOneIn);
  }

  for (const key of ['nigeriaPricingEnabled', 'nigeriaVpnCheck', 'nigeriaTimeZoneCheck', 'referralEnabled', 'freeMultiplayerEnabled'] as const) {
    if (partial[key] !== undefined) next[key] = Boolean(partial[key]);
  }

  if (partial.nigeriaDiscountPercent !== undefined) {
    next.nigeriaDiscountPercent = numberInRange(partial.nigeriaDiscountPercent, 0, 90, 'nigeriaDiscountPercent');
  }
  if (partial.referralMaxRewarded !== undefined) {
    next.referralMaxRewarded = Math.round(numberInRange(partial.referralMaxRewarded, 0, 1000, 'referralMaxRewarded'));
  }
  if (partial.referralRewardNox !== undefined) {
    next.referralRewardNox = Math.round(numberInRange(partial.referralRewardNox, 0, 1_000_000, 'referralRewardNox'));
  }
  if (partial.referralRewardFreeGames !== undefined) {
    next.referralRewardFreeGames = Math.round(numberInRange(partial.referralRewardFreeGames, 0, 100, 'referralRewardFreeGames'));
  }

  return next;
}

// Persists an already-validated config and makes it live.
export async function saveConfig(next: GameConfig): Promise<GameConfig> {
  const { error } = await supabase
    .from('game_config')
    .upsert({ id: 1, data: next, updated_at: new Date().toISOString() });

  if (error) {
    throw new Error('Failed to save config: ' + error.message);
  }

  currentConfig = next;
  return currentConfig;
}

export async function updateConfig(partial: Partial<GameConfig>): Promise<GameConfig> {
  return saveConfig(buildNextConfig(partial));
}