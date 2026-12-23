import type {
  Atlas,
  AtlasRoute,
  AtlasStop,
  Itinerary,
  Place,
  Timetable,
  TimetableEntry,
  TripLeg,
} from "./atlas/types";
import type { BikeStation } from "./bikeshare";
import { bikeMinutes, nearbyStations } from "./bikeshare";
import { haversineMeters, roadMinutes, walkMinutes } from "./geo";
import { isFinitePoint, nearbyStops, placeFromStop } from "./search";
import { MIX_FAMILIES, mixFamily } from "./mix-name";
import { nextAfter } from "./time";

function stopById(atlas: Atlas): Map<string, AtlasStop> {
  return new Map(atlas.stops.map((s) => [s.id, s]));
}

function routeById(atlas: Atlas): Map<string, AtlasRoute> {
  return new Map(atlas.routes.map((r) => [r.id, r]));
}

export function lookupStopIds(stop: AtlasStop): string[] {
  const ids = [stop.id];
  if (stop.children) ids.push(...stop.children);
  if (stop.parent) ids.push(stop.parent);
  return ids;
}

function lookupIds(stop: AtlasStop): string[] {
  return lookupStopIds(stop);
}

function indexOnDir(dirStops: string[], stop: AtlasStop): number {
  const ids = new Set(lookupIds(stop));
  for (let i = 0; i < dirStops.length; i++) {
    if (ids.has(dirStops[i])) return i;
  }
  return -1;
}

function entriesForStop(timetable: Timetable, stop: AtlasStop): TimetableEntry[] {
  const out: TimetableEntry[] = [];
  for (const id of lookupIds(stop)) {
    const rows = timetable[id];
    if (rows) out.push(...rows);
  }
  return out;
}

/**
 * Service-day passes for one instant. `shift` is subtracted from the stored
 * GTFS minute, so yesterday's 24:19 is read as today's 00:19.
 *
 * Tomorrow is not one of these passes. It is a fallback with its own calendar
 * (`following`), consulted only for a line that ran today and has run out.
 * Without `following` there is no fallback: a board that cannot see tomorrow's
 * calendar says nothing about tomorrow rather than repeating today.
 */
function servicePasses(
  active: Set<number>,
  carriedOver?: Set<number>,
): Array<{ services: Set<number>; shift: number }> {
  const passes = [{ services: active, shift: 0 }];
  if (carriedOver && carriedOver.size > 0) passes.unshift({ services: carriedOver, shift: 1440 });
  return passes;
}

function nextDeparture(
  timetable: Timetable,
  stop: AtlasStop,
  routeId: string,
  dir: number,
  now: number,
  active: Set<number>,
  headsign?: string,
  carriedOver?: Set<number>,
  following?: Set<number>,
): { depart: number; headsign: string } | null {
  let best: { depart: number; headsign: string } | null = null;
  const rows = entriesForStop(timetable, stop).filter((row) => {
    if (row.r !== routeId) return false;
    if (row.d !== dir && dir != null) return false;
    return !(headsign && row.h && row.h !== headsign);
  });
  const consider = (depart: number | null, row: TimetableEntry) => {
    if (depart != null && (!best || depart < best.depart)) best = { depart, headsign: row.h };
  };
  let ranToday = false;
  for (const { services, shift } of servicePasses(active, carriedOver)) {
    for (const row of rows) {
      if (!row.s.some((s) => services.has(s))) continue;
      if (shift === 0 && row.t.length > 0) ranToday = true;
      // A carried-over pass only ever contributes the agency's 24:00+ trips.
      const times = shift === 0 ? row.t : row.t.filter((t) => t >= 1440).map((t) => t - shift);
      consider(nextAfter(times, now), row);
    }
  }
  if (ranToday && following) {
    for (const row of rows) {
      if (!row.s.some((s) => following.has(s))) continue;
      const tomorrow = nextAfter(row.t, now - 1440);
      consider(tomorrow == null ? null : tomorrow + 1440, row);
    }
  }
  return best;
}

export function connectorWalk(
  alight: AtlasStop,
  board: AtlasStop | undefined,
  waitMinutes: number,
  /** The agency's declared minimum for this pair, where `transfers.txt` gives one. */
  minConnect = 2,
): Extract<TripLeg, { kind: "walk" }> {
  const dest = board ?? alight;
  const same = !board || board.id === alight.id;
  const meters = same ? 80 : Math.round(haversineMeters(alight, dest));
  const floor = Math.max(2, minConnect);
  const minutes = same ? Math.max(floor, waitMinutes) : Math.max(floor, walkMinutes(meters));
  return {
    kind: "walk",
    minutes,
    meters,
    from: placeFromStop(alight),
    to: placeFromStop(dest),
  };
}

/**
 * `transfers.txt` is parsed by the ingest and shipped in `atlas.transfers`
 * (745 rows for Québec, 361 for Sherbrooke at ccbb91e) and no planner has ever
 * read it. The connection below was a flat 2 minutes, so a pair the agency
 * declares as needing 7 minutes got a 2-minute plan the rider cannot make, and
 * a pair the agency marks `transfer_type=3` (transfer not possible) was still
 * offered.
 */
type TransferRules = {
  /** `${from}|${to}` -> whole minutes the agency requires between the two. */
  minMinutes: Map<string, number>;
  /** `${from}|${to}` pairs the agency says cannot be used at all. */
  forbidden: Set<string>;
};

function transferRules(atlas: Atlas): TransferRules {
  const minMinutes = new Map<string, number>();
  const forbidden = new Set<string>();
  for (const row of atlas.transfers ?? []) {
    if (!row || typeof row.from !== "string" || typeof row.to !== "string") continue;
    const key = `${row.from}|${row.to}`;
    if (row.type === 3) forbidden.add(key);
    if (Number.isFinite(row.sec) && row.sec > 0) {
      // Round up: 90 s is two minutes of a rider's day, not one.
      const minutes = Math.ceil(row.sec / 60);
      minMinutes.set(key, Math.max(minMinutes.get(key) ?? 0, minutes));
    }
  }
  return { minMinutes, forbidden };
}

/** Every id pair that could describe this connection, parents and children included. */
function transferKeys(alight: AtlasStop, board: AtlasStop): string[] {
  const keys: string[] = [];
  for (const a of lookupStopIds(alight)) for (const b of lookupStopIds(board)) keys.push(`${a}|${b}`);
  return keys;
}

function hopSum(hops: number[], from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to && i < hops.length; i++) n += hops[i];
  return Math.max(1, n);
}

function itineraryId(parts: string[]): string {
  return parts.join("|");
}

export function departuresAtStop(
  atlas: Atlas,
  timetable: Timetable,
  stop: AtlasStop,
  now: number,
  active: Set<number>,
  limit = 32,
  carriedOver?: Set<number>,
  following?: Set<number>,
) {
  const routes = routeById(atlas);
  const rows: Array<{
    routeId: string;
    shortName: string;
    color: string;
    textColor: string;
    headsign: string;
    type: number;
    agencyId?: string;
    depart: number;
    wait: number;
    times: number[];
  }> = [];

  /*
   * One row per route+headsign, with the minutes of BOTH service days merged
   * into it. Pushing a row per pass and deduping afterwards would keep only
   * whichever sorted first: at 00:15 the carried-over row wins on `depart` and
   * the rest of today's service silently drops off that row's `times`.
   */
  const merged = new Map<
    string,
    { route: AtlasRoute; headsign: string; minutes: number[]; ranToday: boolean; tomorrow: number }
  >();
  const entries = entriesForStop(timetable, stop);
  for (const { services, shift } of servicePasses(active, carriedOver)) {
    for (const entry of entries) {
      if (!entry.s.some((s) => services.has(s))) continue;
      const route = routes.get(entry.r);
      if (!route) continue;
      // A carried-over pass only ever contributes the agency's 24:00+ trips,
      // read back onto this civil day.
      const minutes =
        shift === 0 ? entry.t : entry.t.filter((t) => t >= 1440).map((t) => t - shift);
      if (minutes.length === 0) continue;
      const headsign = entry.h || route.longName;
      const key = `${route.id}|${headsign}`;
      const slot = merged.get(key);
      if (slot) {
        slot.minutes.push(...minutes);
        slot.ranToday ||= shift === 0;
      } else {
        merged.set(key, { route, headsign, minutes: [...minutes], ranToday: shift === 0, tomorrow: Infinity });
      }
    }
  }
  // Tomorrow's first trip comes off tomorrow's calendar, for lines that ran today.
  if (following) {
    for (const entry of entries) {
      if (entry.t.length === 0 || !entry.s.some((s) => following.has(s))) continue;
      const route = routes.get(entry.r);
      const slot = route && merged.get(`${route.id}|${entry.h || route.longName}`);
      if (slot?.ranToday) slot.tomorrow = Math.min(slot.tomorrow, entry.t[0] + 1440);
    }
  }

  for (const { route, headsign, minutes, tomorrow } of merged.values()) {
    minutes.sort((a, b) => a - b);
    const upcoming = minutes.filter((t) => t >= now).slice(0, 6);
    // Only a line with nothing left at all falls back to its first trip
    // tomorrow, and only if it runs tomorrow.
    const wrapped = upcoming.length > 0 ? upcoming : Number.isFinite(tomorrow) ? [tomorrow] : [];
    if (wrapped.length === 0) continue;
    const depart = wrapped[0];
    rows.push({
      routeId: route.id,
      shortName: route.shortName,
      color: route.color,
      textColor: route.textColor,
      headsign,
      type: route.type,
      agencyId: route.agencyId,
      depart,
      wait: depart - now,
      times: wrapped,
    });
  }

  rows.sort((a, b) => a.depart - b.depart || a.shortName.localeCompare(b.shortName, "fr"));
  const unique = rows;
  const cap = Math.min(48, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 32)));
  return unique.slice(0, cap);
}

export function planTrip(
  atlas: Atlas,
  timetable: Timetable,
  from: Place,
  to: Place,
  now: number,
  active: Set<number>,
  bikes: BikeStation[] = [],
  carriedOver?: Set<number>,
  following?: Set<number>,
): Itinerary[] {
  if (!atlas || !timetable || !isFinitePoint(from) || !isFinitePoint(to) || !Number.isFinite(now)) return [];
  const routes = routeById(atlas);
  const stops = stopById(atlas);
  const rules = transferRules(atlas);
  const rapidStops = atlas.stops.filter((stop) => {
    if (stop.kind === 1) return true;
    return stop.routes.some((id) => routes.get(id)?.type === 1 || routes.get(id)?.type === 2);
  });
  const fromStops = (
    from.stopId
      ? nearbyStops(atlas.stops, from, 220, 6).concat(
          stops.get(from.stopId) ? [{ ...stops.get(from.stopId)!, meters: 0 }] : [],
        )
      : nearbyStops(atlas.stops, from, 700, 12)
  ).concat(nearbyStops(rapidStops, from, 1300, 8));
  const toStops = (
    to.stopId
      ? nearbyStops(atlas.stops, to, 220, 6).concat(
          stops.get(to.stopId) ? [{ ...stops.get(to.stopId)!, meters: 0 }] : [],
        )
      : nearbyStops(atlas.stops, to, 700, 12)
  ).concat(nearbyStops(rapidStops, to, 1300, 8));

  const uniq = (list: Array<AtlasStop & { meters?: number }>) => {
    const map = new Map<string, AtlasStop & { meters?: number }>();
    for (const s of list) {
      const prev = map.get(s.id);
      if (!prev || (s.meters ?? 0) < (prev.meters ?? 0)) map.set(s.id, s);
    }
    return [...map.values()];
  };
  const origins = uniq(fromStops);
  const dests = uniq(toStops);

  const found: Itinerary[] = [];

  const walkM = haversineMeters(from, to);
  if (Number.isFinite(walkM) && walkM <= 2800) {
    const minutes = walkMinutes(walkM);
    if (minutes > 0) {
      found.push({
        id: itineraryId(["walk", from.label, to.label]),
        minutes,
        walkMeters: Math.round(walkM),
        transfers: 0,
        depart: now,
        arrive: now + minutes,
        legs: [{ kind: "walk", minutes, meters: Math.round(walkM), from, to }],
      });
    }
  }
  if (Number.isFinite(walkM) && walkM >= 500 && walkM < 200_000) {
    const minutes = roadMinutes(walkM);
    const walkMin = walkMinutes(walkM);
    if (minutes > 0 && minutes !== walkMin) {
      found.push({
        id: itineraryId(["road", from.label, to.label]),
        minutes,
        walkMeters: 0,
        transfers: 0,
        depart: now,
        arrive: now + minutes,
        legs: [{ kind: "road", minutes, meters: Math.round(walkM), from, to }],
      });
    }
  }

  for (const origin of origins) {
    for (const dest of dests) {
      if (origin.id === dest.id) continue;
      const destLine = new Set(
        dest.routes
          .map((id) => routes.get(id))
          .filter((route): route is AtlasRoute => Boolean(route))
          .map((route) => `${route.agencyId}|${route.shortName}`),
      );
      const shared = origin.routes.filter((id) => {
        if (dest.routes.includes(id)) return true;
        const route = routes.get(id);
        return Boolean(route && destLine.has(`${route.agencyId}|${route.shortName}`));
      });
      for (const routeId of shared) {
        const route = routes.get(routeId);
        if (!route) continue;
        for (const dir of route.dirs) {
          const i = indexOnDir(dir.stops, origin);
          const j = indexOnDir(dir.stops, dest);
          if (i < 0 || j <= i) continue;
          const ride = hopSum(dir.hops, i, j);
          const walk1 = haversineMeters(from, origin);
          const walk2 = haversineMeters(dest, to);
          const w1 = walk1 > 40 ? walkMinutes(walk1) : 0;
          const w2 = walk2 > 40 ? walkMinutes(walk2) : 0;
          // Search from the minute the rider can actually be at the stop. Searching
          // from `now` and then clamping with Math.max names a boarding minute that
          // is not a scheduled departure: the chosen bus has already gone.
          const next = nextDeparture(timetable, origin, route.id, dir.id, now + w1, active, undefined, carriedOver, following);
          if (!next) continue;
          const board = next.depart;
          const arriveRide = board + ride;
          const arrive = arriveRide + w2;
          const oPlace = placeFromStop(origin);
          const dPlace = placeFromStop(dest);
          const legs: TripLeg[] = [];
          if (w1 > 0) {
            legs.push({
              kind: "walk",
              minutes: w1,
              meters: Math.round(walk1),
              from,
              to: oPlace,
            });
          }
          legs.push({
            kind: "transit",
            minutes: ride,
            routeId: route.id,
            shortName: route.shortName,
            color: route.color,
            textColor: route.textColor,
            headsign: next.headsign || dir.headsign,
            type: route.type,
            agencyId: route.agencyId,
            from: oPlace,
            to: dPlace,
            depart: board,
            arrive: arriveRide,
            stopIds: dir.stops.slice(i, j + 1),
            line: dir.line,
          });
          if (w2 > 0) {
            legs.push({
              kind: "walk",
              minutes: w2,
              meters: Math.round(walk2),
              from: dPlace,
              to,
            });
          }
          found.push({
            id: itineraryId(["direct", route.id, String(dir.id), origin.id, dest.id, String(board)]),
            minutes: arrive - now,
            walkMeters: Math.round((w1 ? walk1 : 0) + (w2 ? walk2 : 0)),
            transfers: 0,
            depart: w1 > 0 ? now : board,
            arrive,
            legs,
          });
        }
      }
    }
  }

  if (bikes.length > 0) {
    const start = nearbyStations(bikes, from, 480, "bikes", 1)[0];
    const end = nearbyStations(bikes, to, 480, "docks", 1)[0];
    if (start && end && start.id !== end.id) {
      const rideM = haversineMeters(start, end);
      const toStart = haversineMeters(from, start);
      const fromEnd = haversineMeters(end, to);
      const w1 = toStart > 40 ? walkMinutes(toStart) : 0;
      const ride = bikeMinutes(rideM);
      const w2 = fromEnd > 40 ? walkMinutes(fromEnd) : 0;
      const startPlace = { label: start.name, lon: start.lon, lat: start.lat };
      const endPlace = { label: end.name, lon: end.lon, lat: end.lat };
      const legs: TripLeg[] = [];
      if (w1 > 0) {
        legs.push({ kind: "walk", minutes: w1, meters: Math.round(toStart), from, to: startPlace });
      }
      legs.push({
        kind: "bike",
        minutes: ride,
        meters: Math.round(rideM),
        system: start.system,
        from: startPlace,
        to: endPlace,
      });
      if (w2 > 0) {
        legs.push({ kind: "walk", minutes: w2, meters: Math.round(fromEnd), from: endPlace, to });
      }
      found.push({
        id: itineraryId(["bike", start.id, end.id]),
        minutes: w1 + ride + w2,
        walkMeters: Math.round((w1 ? toStart : 0) + (w2 ? fromEnd : 0)),
        transfers: 0,
        depart: now,
        arrive: now + w1 + ride + w2,
        legs,
      });
    }
  }

  transferSearch: for (const origin of origins.slice(0, 6)) {
    for (const dest of dests.slice(0, 6)) {
      for (const routeAId of origin.routes.slice(0, 8)) {
        for (const routeBId of dest.routes.slice(0, 8)) {
          if (routeAId === routeBId) continue;
          const routeA = routes.get(routeAId);
          const routeB = routes.get(routeBId);
          if (!routeA || !routeB) continue;
          for (const dirA of routeA.dirs) {
            const iA = indexOnDir(dirA.stops, origin);
            if (iA < 0) continue;
            for (const dirB of routeB.dirs) {
              const jB = indexOnDir(dirB.stops, dest);
              if (jB < 0) continue;
              let bestT: {
                stop: AtlasStop;
                walkTo?: AtlasStop;
                iT: number;
                jT: number;
              } | null = null;
              for (let iT = iA + 1; iT < dirA.stops.length; iT++) {
                const tid = dirA.stops[iT];
                const transferStop = stops.get(tid);
                if (!transferStop) continue;
                const jT = indexOnDir(dirB.stops, transferStop);
                if (jT < 0 || jT >= jB) continue;
                if (!bestT || iT - iA + (jB - jT) < bestT.iT - iA + (jB - bestT.jT)) {
                  bestT = { stop: transferStop, iT, jT };
                }
              }
              if (
                !bestT &&
                (routeA.type === 1 ||
                  routeB.type === 1 ||
                  routeA.agencyId !== routeB.agencyId)
              ) {
                let walkM = Infinity;
                const aEnd = Math.min(dirA.stops.length, iA + 14);
                for (let iT = iA + 1; iT < aEnd; iT++) {
                  const stopA = stops.get(dirA.stops[iT]);
                  if (!stopA) continue;
                  const bEnd = Math.min(jB, 18);
                  for (let jT = 0; jT < bEnd; jT++) {
                    const stopB = stops.get(dirB.stops[jT]);
                    if (!stopB || stopB.id === stopA.id) continue;
                    const gap = haversineMeters(stopA, stopB);
                    if (gap > 80 && gap < 1300 && gap < walkM) {
                      walkM = gap;
                      bestT = { stop: stopA, walkTo: stopB, iT, jT };
                    }
                  }
                }
              }
              if (!bestT) continue;
              const walk1 = haversineMeters(from, origin);
              const w1 = walk1 > 40 ? walkMinutes(walk1) : 0;
              // Same as the direct case: the first leg must leave at or after the
              // minute the rider can reach the stop, not at or after `now`.
              const boardStop = bestT.walkTo ?? bestT.stop;
              const keys = transferKeys(bestT.stop, boardStop);
              if (keys.some((key) => rules.forbidden.has(key))) continue;
              // The agency's own minimum, where it declares one; 2 min otherwise.
              const minConnect = Math.max(
                2,
                ...keys.map((key) => rules.minMinutes.get(key) ?? 0),
              );
              const nextA = nextDeparture(
                timetable,
                origin,
                routeA.id,
                dirA.id,
                now + w1,
                active,
                undefined,
                carriedOver,
                following,
              );
              if (!nextA) continue;
              const rideA = hopSum(dirA.hops, iA, bestT.iT);
              const boardA = nextA.depart;
              const arriveA = boardA + rideA;
              const nextB = nextDeparture(
                timetable,
                boardStop,
                routeB.id,
                dirB.id,
                arriveA + minConnect,
                active,
                undefined,
                carriedOver,
                following,
              );
              if (!nextB) continue;
              const rideB = hopSum(dirB.hops, bestT.jT, jB);
              const boardB = Math.max(arriveA + minConnect, nextB.depart);
              const arriveB = boardB + rideB;
              const walk2 = haversineMeters(dest, to);
              const w2 = walk2 > 40 ? walkMinutes(walk2) : 0;
              const arrive = arriveB + w2;
              const oPlace = placeFromStop(origin);
              const tPlace = placeFromStop(bestT.stop);
              const boardPlace = placeFromStop(bestT.walkTo ?? bestT.stop);
              const dPlace = placeFromStop(dest);
              const gap = connectorWalk(bestT.stop, bestT.walkTo, boardB - arriveA, minConnect);
              const legs: TripLeg[] = [];
              if (w1 > 0) {
                legs.push({
                  kind: "walk",
                  minutes: w1,
                  meters: Math.round(walk1),
                  from,
                  to: oPlace,
                });
              }
              legs.push({
                kind: "transit",
                minutes: rideA,
                routeId: routeA.id,
                shortName: routeA.shortName,
                color: routeA.color,
                textColor: routeA.textColor,
                headsign: nextA.headsign || dirA.headsign,
                type: routeA.type,
                agencyId: routeA.agencyId,
                from: oPlace,
                to: tPlace,
                depart: boardA,
                arrive: arriveA,
                stopIds: dirA.stops.slice(iA, bestT.iT + 1),
                line: dirA.line,
              });
              legs.push(gap);
              legs.push({
                kind: "transit",
                minutes: rideB,
                routeId: routeB.id,
                shortName: routeB.shortName,
                color: routeB.color,
                textColor: routeB.textColor,
                headsign: nextB.headsign || dirB.headsign,
                type: routeB.type,
                agencyId: routeB.agencyId,
                from: boardPlace,
                to: dPlace,
                depart: boardB,
                arrive: arriveB,
                stopIds: dirB.stops.slice(bestT.jT, jB + 1),
                line: dirB.line,
              });
              if (w2 > 0) {
                legs.push({
                  kind: "walk",
                  minutes: w2,
                  meters: Math.round(walk2),
                  from: dPlace,
                  to,
                });
              }
              found.push({
                id: itineraryId([
                  "xfer",
                  routeA.id,
                  routeB.id,
                  origin.id,
                  bestT.stop.id,
                  dest.id,
                  String(boardA),
                ]),
                minutes: arrive - now,
                walkMeters: Math.round((w1 ? walk1 : 0) + (w2 ? walk2 : 0) + gap.meters),
                transfers: 1,
                depart: w1 > 0 ? now : boardA,
                arrive,
                legs,
              });
              if (found.length > 18) break transferSearch;
            }
          }
        }
      }
    }
  }

  const usable = found.filter((item) => item.minutes <= 12 * 60);
  const pool = usable.length > 0 ? usable : found;
  pool.sort((a, b) => a.minutes - b.minutes || a.arrive - b.arrive || a.walkMeters - b.walkMeters);
  const unique: Itinerary[] = [];
  const seen = new Set<string>();
  const signatureOf = (item: Itinerary) =>
    item.legs
      .map((leg) =>
        leg.kind === "walk"
          ? `w:${leg.to.label}`
          : leg.kind === "bike"
            ? `b:${leg.system}:${leg.from.label}`
            : leg.kind === "road"
              ? `r:${leg.to.label}`
              : `t:${leg.shortName}:${leg.headsign}:${leg.from.stopId}`,
      )
      .join(">");
  const take = (item: Itinerary) => {
    const signature = signatureOf(item);
    if (seen.has(signature)) return false;
    seen.add(signature);
    unique.push(item);
    return true;
  };
  for (const item of pool) {
    take(item);
    if (unique.length >= 6) break;
  }
  for (const family of MIX_FAMILIES) {
    if (unique.some((item) => mixFamily(item) === family)) continue;
    const extra = pool.find((item) => mixFamily(item) === family);
    if (extra) take(extra);
  }
  unique.sort((a, b) => a.minutes - b.minutes || a.arrive - b.arrive || a.walkMeters - b.walkMeters);
  return unique.slice(0, 8);
}
