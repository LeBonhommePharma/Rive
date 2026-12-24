import type { Clock, Network } from "../../public/Transit/schedule.js";
import type { Atlas, AtlasRoute, AtlasStop } from "./atlas/types";
import { departuresAtStop, type Departure } from "./planner";
import { mergeStopsWithDetours, type Detour } from "./realtime";
import { fold, isFinitePoint, nearbyStops } from "./search";
import { formatClock } from "./time";

export type NearbyLine = {
  routeId: string;
  shortName: string;
  color: string;
  textColor: string;
  longName: string;
  type: number;
  meters: number;
  stopId: string;
  towardDest: boolean;
};

export type LineDue = {
  routeId: string;
  shortName: string;
  color: string;
  textColor: string;
  stopId: string;
  stopName: string;
  meters: number;
  headsign: string;
  depart: number;
  wait: number;
  clocks: string[];
};

/** What a rider calls a line. An agency may file each variant, and each season, under an id of its own. */
const lineOf = (route: Pick<AtlasRoute, "agencyId" | "shortName">) => `${route.agencyId}|${route.shortName}`;

/** How far away a line's stop may be for the line to be offered, and so for its departures to be shown. */
const LINE_REACH_M = 1200;

export function nearbyLines(
  atlas: Atlas,
  here: { lon: number; lat: number },
  dest?: { lon: number; lat: number } | null,
  radiusM = LINE_REACH_M,
  detours: Detour[] = [],
): NearbyLine[] {
  if (!isFinitePoint(here)) return [];
  const stops = (detours.length ? mergeStopsWithDetours(atlas.stops, detours) : atlas.stops) as typeof atlas.stops;
  const near = nearbyStops(stops, here, radiusM, 24);
  if (near.length === 0) return [];
  const routes = new Map(atlas.routes.map((route) => [route.id, route]));
  const linesOf = (stop: AtlasStop) => stop.routes.flatMap((id) => routes.get(id) ?? []).map(lineOf);
  const destLines = new Set(
    dest && isFinitePoint(dest) ? nearbyStops(atlas.stops, dest, 900, 16).flatMap(linesOf) : [],
  );
  const best = new Map<string, NearbyLine>();
  for (const stop of near) {
    for (const routeId of stop.routes) {
      const route = routes.get(routeId);
      if (!route || !route.shortName) continue;
      const line = lineOf(route);
      const prev = best.get(line);
      if (prev && prev.meters <= stop.meters) continue;
      best.set(line, {
        routeId: route.id,
        shortName: route.shortName,
        color: route.color,
        textColor: route.textColor,
        longName: route.longName,
        type: route.type,
        meters: stop.meters,
        stopId: stop.id,
        towardDest: destLines.has(line),
      });
    }
  }
  return [...best.values()].sort((a, b) => {
    const metroA = a.type === 1 ? 0 : 1;
    const metroB = b.type === 1 ? 0 : 1;
    if (metroA !== metroB) return metroA - metroB;
    if (a.towardDest !== b.towardDest) return a.towardDest ? -1 : 1;
    if (a.meters !== b.meters) return a.meters - b.meters;
    return a.shortName.localeCompare(b.shortName, "fr");
  });
}

function dueRow(row: Departure, stop: AtlasStop & { meters: number }): LineDue {
  return {
    routeId: row.routeId,
    shortName: row.shortName,
    color: row.color,
    textColor: row.textColor,
    stopId: stop.id,
    stopName: stop.name,
    meters: stop.meters,
    headsign: row.headsign,
    depart: row.depart,
    wait: row.wait,
    clocks: row.times.map((minute) => formatClock(minute)),
  };
}

export function nextDueOnLine(
  net: Network,
  here: { lon: number; lat: number },
  routeId: string,
  clock: Clock,
  limit = 12,
  detours: Detour[] = [],
): LineDue[] {
  const route = net.routes.get(routeId);
  if (!isFinitePoint(here) || !route) return [];
  const line = lineOf(route);
  const serves = (stop: AtlasStop) =>
    stop.routes.some((id) => id === routeId || lineOf(net.routes.get(id) ?? { agencyId: "", shortName: "" }) === line);
  const all: AtlasStop[] = net.atlas.stops;
  const stops = detours.length ? (mergeStopsWithDetours(all, detours) as AtlasStop[]) : all;
  const rows = nearbyStops(stops.filter(serves), here, LINE_REACH_M, 16)
    .flatMap((stop) =>
      departuresAtStop(net, stop, clock)
        .filter((row) => lineOf({ agencyId: row.agencyId ?? "", shortName: row.shortName }) === line)
        .map((row) => ({ ...dueRow(row, stop), routeId })),
    );
  return collapseDueByDirection(rows, limit);
}

/** One skittle per route + direction. Keep the closest pole, not the next two copies. */
export function collapseDueByDirection(rows: LineDue[], limit = 12): LineDue[] {
  const ranked = [...rows].sort((a, b) => a.meters - b.meters || a.depart - b.depart);
  const seen = new Set<string>();
  const unique: LineDue[] = [];
  for (const row of ranked) {
    const key = `${row.routeId}|${fold(row.headsign)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
    if (unique.length >= limit) break;
  }
  unique.sort((a, b) => a.depart - b.depart || a.meters - b.meters);
  return unique;
}

/** Every official line that serves this stop, its platforms included. */
export function linesAtStop(atlas: Atlas, stop: AtlasStop): NearbyLine[] {
  const routes = new Map(atlas.routes.map((route) => [route.id, route]));
  const children = new Set(stop.children);
  const ids = new Set([stop, ...atlas.stops.filter((item) => children.has(item.id))].flatMap((item) => item.routes));
  const out: NearbyLine[] = [];
  for (const routeId of ids) {
    const route = routes.get(routeId);
    if (!route || !route.shortName) continue;
    out.push({
      routeId: route.id,
      shortName: route.shortName,
      color: route.color,
      textColor: route.textColor,
      longName: route.longName,
      type: route.type,
      meters: 0,
      stopId: stop.id,
      towardDest: false,
    });
  }
  out.sort((a, b) => {
    const metroA = a.type === 1 ? 0 : 1;
    const metroB = b.type === 1 ? 0 : 1;
    if (metroA !== metroB) return metroA - metroB;
    return a.shortName.localeCompare(b.shortName, "fr");
  });
  return out;
}

export type NearbyBoard = {
  lines: NearbyLine[];
  due: LineDue[];
  stop: (AtlasStop & { meters: number }) | null;
};

/** Nearby chips plus next due per direction, from this point — not from GPS-elsewhere. */
export function nearbyBoard(
  net: Network,
  here: { lon: number; lat: number },
  clock: Clock,
  dest?: { lon: number; lat: number } | null,
  limit = 16,
): NearbyBoard {
  if (!isFinitePoint(here)) return { lines: [], due: [], stop: null };
  const { atlas } = net;
  const near = nearbyStops(atlas.stops, here, 700, 16);
  const best = new Map<string, LineDue>();
  for (const stop of near) {
    for (const row of departuresAtStop(net, stop, clock)) {
      const key = `${lineOf({ agencyId: row.agencyId ?? "", shortName: row.shortName })}|${fold(row.headsign)}`;
      const prev = best.get(key);
      if (!prev || row.depart < prev.depart || (row.depart === prev.depart && stop.meters < prev.meters)) {
        best.set(key, dueRow(row, stop));
      }
    }
  }
  const cap = Math.min(32, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 16)));
  const due = [...best.values()].sort((a, b) => a.depart - b.depart || a.meters - b.meters).slice(0, cap);
  return { lines: nearbyLines(atlas, here, dest), due, stop: near[0] ?? null };
}

export function lineByShortNameOrColor(
  lines: NearbyLine[],
  query: string,
): NearbyLine | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const hex = q.replace(/^#/, "");
  return (
    lines.find((line) => line.shortName.toLowerCase() === q) ||
    lines.find((line) => line.color.replace(/^#/, "").toLowerCase() === hex) ||
    null
  );
}
