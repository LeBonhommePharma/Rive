import { randomBytes } from "node:crypto";
import { isCityId, loadAtlas } from "@/lib/atlas/store";
import { allowRateLimit, isFiniteCoordinate, readJsonBody, requestRateLimitKey } from "@/lib/http";
import { decodePolyline } from "@/lib/geo";
import { emptyProbeStore, fuseRouteProbes, ingestProbe, type ProbeStore } from "@/lib/probe";
import type { CityId } from "@/lib/atlas/types";

export const runtime = "nodejs";

const SESSION_COOKIE = "rive_probe";
const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 512;
/** Live sessions one address may hold, so that no single caller can fill the table. */
const MAX_SESSIONS_PER_CLIENT = 16;

type ProbeSession = {
  store: ProbeStore;
  touchedAt: number;
  owner: string;
};

const sessions = new Map<string, ProbeSession>();

function response(body: unknown, status = 200, token?: string): Response {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (token) {
    headers.set(
      "Set-Cookie",
      `${SESSION_COOKIE}=${token}; Path=/api/probe; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; HttpOnly; Secure; SameSite=Lax`,
    );
  }
  return Response.json(body, { status, headers });
}

function cookieToken(request: Request): string | null {
  const cookie = request.headers.get("cookie") || "";
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  const token = match?.[1] || "";
  return /^[A-Za-z0-9_-]{32,80}$/.test(token) ? token : null;
}

function liveSession(request: Request, now: number): { token: string; session: ProbeSession } | null {
  const token = cookieToken(request);
  const session = token ? sessions.get(token) : undefined;
  if (!token || !session || now - session.touchedAt > SESSION_TTL_MS) return null;
  session.touchedAt = now;
  return { token, session };
}

/**
 * Open a session, or refuse. A live session is never evicted to make room:
 * anyone can ask for new ones, so eviction would let them empty the table of
 * everybody else's.
 */
function openSession(request: Request, store: ProbeStore, now: number): string | null {
  for (const [token, session] of sessions) {
    if (now - session.touchedAt > SESSION_TTL_MS) sessions.delete(token);
  }
  const owner = requestRateLimitKey(request, "probe-session");
  let held = 0;
  for (const session of sessions.values()) if (session.owner === owner) held += 1;
  if (sessions.size >= MAX_SESSIONS || held >= MAX_SESSIONS_PER_CLIENT) return null;
  if (!allowRateLimit(owner, MAX_SESSIONS_PER_CLIENT, SESSION_TTL_MS, now)) return null;
  const token = randomBytes(32).toString("base64url");
  sessions.set(token, { store, touchedAt: now, owner });
  return token;
}

async function routeShape(city: CityId, routeId: string): Promise<[number, number][] | null> {
  const atlas = await loadAtlas(city);
  const route = atlas.routes.find((item) => item.id === routeId);
  if (!route) return null;
  for (const dir of route.dirs) {
    const shape = decodePolyline(dir.line);
    if (shape.length >= 2 && shape.every(([lon, lat]) => isFiniteCoordinate(lon, -180, 180) && isFiniteCoordinate(lat, -90, 90))) {
      return shape;
    }
  }
  return null;
}

export async function POST(request: Request) {
  const now = Date.now();
  if (!allowRateLimit(requestRateLimitKey(request, "probe"), 120, 60_000, now)) return response({ error: "Trop de requêtes.", accepted: false }, 429);
  const parsed = await readJsonBody<Record<string, unknown>>(request);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") {
    return response({ error: "Corps JSON invalide.", accepted: false }, 400);
  }
  const live = liveSession(request, now);
  const store = live?.session.store ?? emptyProbeStore();
  // ingestProbe hands back the same store when it refuses the sample. Comparing
  // lengths instead would call a sample refused whenever an old one expires.
  const next = ingestProbe(store, { ...parsed.value, at: parsed.value.at ?? now }, now);
  const accepted = next !== store;
  // A refused sample leaves nothing to remember, so it opens no session.
  if (!accepted) return response({ accepted, count: store.samples.length }, 200, live?.token);
  if (live) live.session.store = next;
  const token = live?.token ?? openSession(request, next, now);
  if (!token) return response({ error: "Trop de sessions de sondage.", accepted: false }, 429);
  return response({ accepted, count: next.samples.length }, 200, token);
}

export async function PUT(request: Request) {
  const now = Date.now();
  if (!allowRateLimit(requestRateLimitKey(request, "probe"), 120, 60_000, now)) return response({ error: "Trop de requêtes." }, 429);
  const live = liveSession(request, now);
  if (!live) return response({ error: "Session de sondage absente." }, 401);
  const parsed = await readJsonBody<Record<string, unknown>>(request);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") {
    return response({ error: "Corps JSON invalide." }, 400);
  }
  const city = parsed.value.city;
  const routeId = parsed.value.routeId;
  if (typeof city !== "string" || !isCityId(city) || typeof routeId !== "string" || routeId.length > 128 || !routeId) {
    return response({ error: "Fusion incomplète." }, 400);
  }
  const shape = await routeShape(city, routeId);
  if (!shape) return response({ error: "Parcours introuvable." }, 404);
  const fused = fuseRouteProbes({
    store: live.session.store,
    routeId,
    shape,
    now,
    // Expected position and due rows are server-owned, not client authority.
    officialDepart: 0,
  });
  return response({ fused, due: null, officialUnchanged: !fused || fused.etaShiftMinutes === 0 });
}
