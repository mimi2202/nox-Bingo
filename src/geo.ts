/**
 * Where a player is connecting from, for regional (Nigeria) pricing.
 *
 * Looks the connection's IP address up with proxycheck.io, which returns
 * the country and whether the address is a VPN, proxy, Tor exit or data
 * centre. Results are cached per IP. Any failure (no answer, quota used
 * up, private address) counts as "unknown", which always means the
 * normal price: a lookup problem can never make a game cheaper.
 *
 * Set PROXYCHECK_API_KEY (free account at proxycheck.io, 1,000 lookups a
 * day) for more than the keyless 100 lookups a day.
 */
import { GameConfig } from './types';

export interface GeoInfo {
  /** Two-letter country code, e.g. 'NG', or null when unknown. */
  country: string | null;
  /** VPN, proxy, Tor or data-centre address. */
  proxy: boolean;
}

const UNKNOWN: GeoInfo = { country: null, proxy: false };
const CACHE_MS = 6 * 60 * 60 * 1000;
const FAILURE_CACHE_MS = 60 * 1000;
const LOOKUP_TIMEOUT_MS = 2500;
const MAX_CACHE = 20_000;

const cache = new Map<string, { info: GeoInfo; until: number }>();
const inFlight = new Map<string, Promise<GeoInfo>>();

// Address types proxycheck reports that are not a real home or mobile line.
const NOT_RESIDENTIAL = new Set(['vpn', 'tor', 'hosting', 'proxy', 'compromised server', 'inference engine']);

function isPrivateAddress(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/, '');
  return (
    ip === 'unknown' ||
    ip === '::1' ||
    /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(v4) ||
    /^(fc|fd|fe80)/i.test(ip)
  );
}

function remember(ip: string, info: GeoInfo, ms: number) {
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(ip, { info, until: Date.now() + ms });
}

/** Parses a proxycheck.io v2 answer for one address. */
export function parseProxycheck(ip: string, body: unknown): GeoInfo | null {
  if (!body || typeof body !== 'object') return null;
  const status = (body as { status?: unknown }).status;
  if (status !== 'ok' && status !== 'warning') return null;
  const entry = (body as Record<string, unknown>)[ip];
  if (!entry || typeof entry !== 'object') return null;
  const { isocode, proxy, type } = entry as { isocode?: unknown; proxy?: unknown; type?: unknown };
  const country = typeof isocode === 'string' && /^[A-Z]{2}$/.test(isocode) ? isocode : null;
  const typeName = typeof type === 'string' ? type.toLowerCase() : '';
  return { country, proxy: proxy === 'yes' || NOT_RESIDENTIAL.has(typeName) };
}

async function fetchGeo(ip: string): Promise<GeoInfo | null> {
  const key = process.env.PROXYCHECK_API_KEY;
  const url = `https://proxycheck.io/v2/${encodeURIComponent(ip)}?vpn=1&asn=1${key ? '&key=' + encodeURIComponent(key) : ''}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return parseProxycheck(ip, await res.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

let lookup: (ip: string) => Promise<GeoInfo | null> = fetchGeo;

/** Country and VPN status for an address. Never throws. */
export async function geoForIp(ip: string): Promise<GeoInfo> {
  if (isPrivateAddress(ip)) return UNKNOWN;
  const hit = cache.get(ip);
  if (hit && hit.until > Date.now()) return hit.info;
  const pending = inFlight.get(ip);
  if (pending) return pending;
  const p = lookup(ip)
    .then(info => {
      if (info) {
        remember(ip, info, CACHE_MS);
        return info;
      }
      console.warn('[geo] lookup failed for an address; normal prices apply');
      remember(ip, UNKNOWN, FAILURE_CACHE_MS);
      return UNKNOWN;
    })
    .catch(() => UNKNOWN)
    .finally(() => inFlight.delete(ip));
  inFlight.set(ip, p);
  return p;
}

// Nigerian phones and computers report this time zone.
const NIGERIA_TIME_ZONES = new Set(['Africa/Lagos']);

export type RegionalPricingConfig = Pick<
  GameConfig,
  'nigeriaPricingEnabled' | 'nigeriaDiscountPercent' | 'nigeriaVpnCheck' | 'nigeriaTimeZoneCheck'
>;

/**
 * The price multiplier for a player: below 1 only for a confirmed
 * Nigerian connection (Nigerian IP, not a VPN/proxy/data centre, and a
 * Nigerian device time zone, each check as the admin set it).
 */
export function priceMultiplierFor(config: RegionalPricingConfig, geo: GeoInfo, timeZone: unknown): { multiplier: number; region: 'NG' | null } {
  if (!config.nigeriaPricingEnabled || !(config.nigeriaDiscountPercent > 0)) return { multiplier: 1, region: null };
  if (geo.country !== 'NG') return { multiplier: 1, region: null };
  if (config.nigeriaVpnCheck && geo.proxy) return { multiplier: 1, region: null };
  if (config.nigeriaTimeZoneCheck && !(typeof timeZone === 'string' && NIGERIA_TIME_ZONES.has(timeZone))) {
    return { multiplier: 1, region: null };
  }
  return { multiplier: 1 - Math.min(config.nigeriaDiscountPercent, 90) / 100, region: 'NG' };
}

/** For tests only. */
export function setGeoLookupForTests(fn: ((ip: string) => Promise<GeoInfo | null>) | null) {
  lookup = fn ?? fetchGeo;
  cache.clear();
  inFlight.clear();
}
