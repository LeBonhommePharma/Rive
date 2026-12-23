const MINUTE_MS = 60_000;

/**
 * Minutes until the next depart still to come, or null when there is none.
 * Empty / garbage → null, never throws.
 *
 * `now` sets the scale of `departs`:
 *
 *   a number — both are minutes of one service day. The planner writes a trip
 *              past midnight as 1440 and up, so a smaller number is a bus that
 *              has left, never tomorrow's: tomorrow has its own calendar.
 *   a Date   — departs are instants, in epoch milliseconds. Anything read later
 *              than it was written needs this, because a saved minute does not
 *              say which day it belongs to.
 */
export function remainMinutes(departs: unknown, now: number | Date): number | null {
  // Whole clock minutes on both sides, so the count agrees with the times on screen.
  const minuteOf = (value: number) => (now instanceof Date ? Math.floor(value / MINUTE_MS) : value);
  const current = minuteOf(Number(now));
  if (!Number.isFinite(current)) return null;
  const list = Array.isArray(departs) ? departs.slice(0, 16) : [];
  let best: number | null = null;
  for (const raw of list) {
    const wait = minuteOf(Number(raw)) - current;
    if (!Number.isFinite(wait) || wait < 0) continue;
    if (best == null || wait < best) best = wait;
  }
  return best;
}

export type WatchPulse = {
  stop?: string;
  route?: string;
  color?: string;
  clocks?: string[];
  departs?: unknown[];
};

const MAX_WATCH_PAYLOAD_CHARS = 16 * 1024;
const MAX_WATCH_TEXT_LENGTH = 160;
const MAX_WATCH_ITEMS = 8;

function watchText(value: unknown): string {
  return typeof value === "string" ? value.slice(0, MAX_WATCH_TEXT_LENGTH) : "";
}

function watchColor(value: unknown): string {
  const color = watchText(value);
  return /^#[0-9a-f]{3,8}$/i.test(color) ? color : "#ffffff";
}

export function watchPulseFromPayload(payload: unknown): WatchPulse | null {
  if (payload == null) return null;
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed || trimmed.length > MAX_WATCH_PAYLOAD_CHARS) return null;
    try {
      return watchPulseFromPayload(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  if (typeof payload !== "object") return null;
  const row = payload as Record<string, unknown>;
  const stop = watchText(typeof row.stop === "string" ? row.stop : row.s);
  const route = watchText(typeof row.route === "string" ? row.route : row.r);
  const color = watchColor(typeof row.color === "string" ? row.color : row.k);
  const clocksRaw = row.clocks ?? row.t;
  const departsRaw = row.departs ?? row.m;
  const clocks = Array.isArray(clocksRaw)
    ? clocksRaw.filter((item): item is string => typeof item === "string").slice(0, MAX_WATCH_ITEMS).map(watchText)
    : typeof clocksRaw === "string"
      ? clocksRaw.slice(0, 1024).split(",").filter(Boolean).slice(0, MAX_WATCH_ITEMS).map(watchText)
      : [];
  const departs = Array.isArray(departsRaw)
    ? departsRaw.slice(0, MAX_WATCH_ITEMS)
    : typeof departsRaw === "string"
      ? departsRaw.slice(0, 1024).split(",").filter(Boolean).slice(0, MAX_WATCH_ITEMS)
      : [];
  if (!stop && !route && clocks.length === 0 && departs.length === 0) return null;
  return { stop, route, color, clocks, departs };
}
