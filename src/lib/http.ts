import { BlockList, isIP } from "node:net";
import type { Place } from "./atlas/types";

export type JsonRead<T> =
  | { ok: true; value: T }
  | { ok: false };

export const MAX_JSON_BODY_BYTES = 64 * 1024;
export const MAX_QUERY_TEXT_LENGTH = 160;

type RateBucket = { startedAt: number; windowMs: number; count: number };
type RateScope = { total: RateBucket; clients: Map<string, RateBucket> };

const rateScopes = new Map<string, RateScope>();

/**
 * How many clients' worth of full-rate traffic one scope serves in one window.
 *
 * Without a proxy in front, nothing in a request proves where it came from, so
 * a caller can invent an address per request. The ceiling is what still holds
 * then. It also bounds the table: every tracked client has spent at least one
 * request of it.
 */
const SCOPE_CEILING_CLIENTS = 20;

function expired(bucket: RateBucket, now: number): boolean {
  return now - bucket.startedAt >= bucket.windowMs;
}

/**
 * Count one request against `key` ("scope:identity") and against the scope.
 *
 * A live bucket is never evicted, so no flood of new keys can hand a limited
 * client a fresh allowance. A refused request costs the scope nothing, so one
 * client over its own limit cannot spend everybody else's.
 */
export function allowRateLimit(key: string, maxRequests: number, windowMs: number, now = Date.now()): boolean {
  const name = key.split(":", 1)[0];
  let scope = rateScopes.get(name);
  if (!scope || expired(scope.total, now)) {
    const clients = scope?.clients ?? new Map<string, RateBucket>();
    for (const [id, bucket] of clients) {
      if (expired(bucket, now)) clients.delete(id);
    }
    scope = { total: { startedAt: now, windowMs, count: 0 }, clients };
    rateScopes.set(name, scope);
  }
  const known = scope.clients.get(key);
  const client = known && !expired(known, now) ? known : { startedAt: now, windowMs, count: 0 };
  if (client.count >= maxRequests || scope.total.count >= maxRequests * SCOPE_CEILING_CLIENTS) return false;
  client.count += 1;
  scope.total.count += 1;
  scope.clients.set(key, client);
  return true;
}

/** Our own hops: a proxy on this machine, or on the private network behind the public one. */
const OWN_NETWORK = new BlockList();
OWN_NETWORK.addSubnet("10.0.0.0", 8);
OWN_NETWORK.addSubnet("100.64.0.0", 10);
OWN_NETWORK.addSubnet("127.0.0.0", 8);
OWN_NETWORK.addSubnet("169.254.0.0", 16);
OWN_NETWORK.addSubnet("172.16.0.0", 12);
OWN_NETWORK.addSubnet("192.168.0.0", 16);
OWN_NETWORK.addAddress("::1", "ipv6");
OWN_NETWORK.addSubnet("fc00::", 7, "ipv6");
OWN_NETWORK.addSubnet("fe80::", 10, "ipv6");

/** An IPv6 address with an IPv4 tail, in brackets, with a port: the longest honest value. */
const MAX_ADDRESS_LENGTH = 64;

/** One IP address, without the brackets and port some proxies add, or null when it is anything else. */
function parseAddress(raw: string): string | null {
  const text = raw.trim();
  if (text.length > MAX_ADDRESS_LENGTH) return null;
  const bare = /^\[([^\]]+)\](?::\d+)?$/.exec(text)?.[1] ?? /^([\d.]+):\d+$/.exec(text)?.[1] ?? text;
  // A zone ("fe80::1%eth0") is free text, and only means something on the machine that wrote it.
  return isIP(bare) && !bare.includes("%") ? bare : null;
}

/** The part of an address its holder cannot vary: all of an IPv4 address, the /64 of an IPv6 one. */
function addressIdentity(address: string): string {
  if (isIP(address) === 4) return address;
  const [head, tail] = new URL(`http://[${address}]/`).hostname.slice(1, -1).split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    const [high, low] = groups.slice(6).map((group) => Number.parseInt(group, 16));
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/**
 * The network address the nearest proxy saw this request come from.
 *
 * `X-Forwarded-For` grows to the right, each proxy appending the peer it
 * accepted, so only its right-hand end was written by our side; whatever a
 * client sends itself stays on the left. Hops on our own network are skipped.
 * The single-value headers come after it: a proxy that does not know them
 * passes on whatever the client wrote there.
 */
function clientAddress(headers: Headers): string | null {
  let nearest: string | null = null;
  for (const raw of (headers.get("x-forwarded-for") ?? "").split(",").reverse()) {
    const hop = parseAddress(raw);
    // Nothing beyond an entry that is not an address was written by our side.
    if (!hop) break;
    if (!OWN_NETWORK.check(hop, isIP(hop) === 6 ? "ipv6" : "ipv4")) return hop;
    nearest ??= hop;
  }
  return (
    nearest ??
    parseAddress(headers.get("x-real-ip") ?? "") ??
    parseAddress(headers.get("cf-connecting-ip") ?? "")
  );
}

/**
 * The bucket a request is counted in. Never a cookie or any other value the
 * client chooses: a caller that can mint its own identity is never limited.
 * Requests without a readable address share one bucket.
 */
export function requestRateLimitKey(request: Request, scope: string): string {
  const address = clientAddress(request.headers);
  return `${scope}:${address ? addressIdentity(address) : "anonymous"}`;
}

export async function readJsonBody<T = unknown>(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<JsonRead<T>> {
  const advertised = request.headers.get("content-length");
  if (advertised != null) {
    if (!/^\d+$/.test(advertised)) return { ok: false };
    const length = Number(advertised);
    if (!Number.isSafeInteger(length) || length > maxBytes) return { ok: false };
  }
  if (!request.body) return { ok: false };

  try {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) as T };
  } catch {
    return { ok: false };
  }
}

export function parseClock(value: unknown): Date | null {
  if (typeof value !== "string" || value === "" || value.length > 64) return null;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return null;
  return at;
}

export function isFiniteCoordinate(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

export function isPlace(value: unknown): value is Place {
  if (!value || typeof value !== "object") return false;
  const place = value as Place;
  return (
    typeof place.label === "string" &&
    place.label.length > 0 &&
    place.label.length <= MAX_QUERY_TEXT_LENGTH &&
    isFiniteCoordinate(place.lon, -180, 180) &&
    isFiniteCoordinate(place.lat, -90, 90)
  );
}
