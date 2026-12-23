/* Rive schedule engine. Copyright 2026 Rive contributors. Apache-2.0
 *
 * Reads atlas.json with trips.json (see scripts/gtfs-trips.mjs for its format)
 * and answers two questions: what leaves this stop, and how do I get there.
 * No DOM and no network. The page riders load, the watch face's page and the
 * Next app all run this one copy.
 *
 * Minutes here count from the start of today's service day. That is midnight,
 * except on the two nights a year the clocks change: GTFS measures a day from
 * noon minus twelve hours. `wallMinutes` turns them into what a clock shows.
 */

/** @typedef {{ id: string, name: string, lon: number, lat: number, code?: string, kind?: number, agencyId?: string, parent?: string, children?: string[], routes?: string[] }} Stop */
/** @typedef {{ id: string, shortName: string, longName: string, type: number, color: string, textColor: string, agencyId: string, dirs: Array<{ id: number, headsign: string, line: string, stops: string[] }> }} Route */
/** @typedef {{ lon: number, lat: number, label?: string, name?: string, stopId?: string }} Place */
/** @typedef {{ routeId: string, shortName: string, color: string, textColor: string, headsign: string, type: number, agencyId: string, depart: number, wait: number, times: number[], tomorrow: boolean }} BoardRow */
/** @typedef {{ kind: "walk", minutes: number, meters: number, from: Place, to: Place }} WalkLeg */
/** @typedef {{ kind: "transit", minutes: number, routeId: string, shortName: string, color: string, textColor: string, headsign: string, type: number, agencyId: string, dir: number, from: Place, to: Place, depart: number, arrive: number, stopIds: string[] }} RideLeg */
/** @typedef {{ id: string, minutes: number, walkMeters: number, transfers: number, depart: number, arrive: number, legs: Array<WalkLeg | RideLeg> }} Journey */

const TZ = "America/Montreal";
const DAY = 1440;
const MINUTE_MS = 60_000;
const DAY_MS = DAY * MINUTE_MS;

/* ------------------------------------------------------------------ clock */

const civilParts = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/** What a Montréal clock and calendar show at an instant: days since 1970, and minutes since midnight. */
export function civilTime(ms) {
  const part = {};
  for (const { type, value } of civilParts.formatToParts(new Date(ms))) part[type] = Number(value);
  return {
    day: Date.UTC(part.year, part.month - 1, part.day) / DAY_MS,
    minutes: part.hour * 60 + part.minute,
  };
}

/** Days since 1970 of a YYYYMMDD. */
export function dayNumber(stamp) {
  return Date.UTC(Number(stamp.slice(0, 4)), Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8))) / DAY_MS;
}

const origins = new Map();

/** The instant from which the GTFS times of a service day are counted: its noon, minus twelve hours. */
export function serviceOrigin(day) {
  let origin = origins.get(day);
  if (origin === undefined) {
    const guess = day * DAY_MS + 17 * 60 * MINUTE_MS; // noon EST, 13:00 EDT: never in the hour that changes
    const seen = civilTime(guess);
    origin = guess - ((seen.day - day) * DAY + seen.minutes) * MINUTE_MS;
    origins.set(day, origin);
  }
  return origin;
}

/**
 * The instant of a wall-clock time on a day. Of a time the clocks skip, the one
 * an hour later; of a time they repeat, the first.
 */
export function instantOf(day, minutes) {
  const guess = serviceOrigin(day) + minutes * MINUTE_MS;
  const seen = civilTime(guess);
  const off = (day - seen.day) * DAY + minutes - seen.minutes;
  if (off === 0) return guess;
  const moved = guess + off * MINUTE_MS;
  return civilTime(moved).minutes === ((minutes % DAY) + DAY) % DAY ? moved : guess;
}

/* ---------------------------------------------------------------- network */

export class MismatchedFiles extends Error {
  constructor() {
    super("atlas.json and trips.json come from two different builds");
    this.name = "MismatchedFiles";
  }
}

function decodeNumbers(text) {
  if (text.includes(",")) return text.split(",").map(Number);
  return Array.from(text, (c) => parseInt(c, 36));
}

/** Minutes after the first departure at which a run arrives at and leaves each stop. */
function decodeRun(text) {
  const [hops, waits] = text.split("|").map(decodeNumbers);
  let at = 0;
  const leave = hops.map((hop) => (at += hop));
  return { leave, arrive: waits ? leave.map((minute, i) => minute - waits[i]) : leave };
}

/**
 * Index one city. Cheap: lists of times are only unpacked for the lines asked about.
 * @param {any} atlas
 * @param {any} trips
 */
export function openNetwork(atlas, trips) {
  if (trips?.v !== 1) throw new Error("unknown trips.json format");
  if (trips.build !== atlas.meta?.build) throw new MismatchedFiles();
  /** @type {Map<string, Route>} */
  const routes = new Map([...(trips.routes ?? []), ...atlas.routes].map((route) => [route.id, route]));
  /** @type {Map<string, Stop>} */
  const stops = new Map([...(trips.stopsExtra ?? []), ...atlas.stops].map((stop) => [stop.id, stop]));
  /** @type {Map<string, number>} */
  const stopIndex = new Map(trips.stops.map((id, i) => [id, i]));
  const places = trips.stops.map((id) => stops.get(id));
  const calls = trips.stops.map(() => []);
  let lastMinute = 0;
  const patterns = trips.patterns.map((packed, p) => {
    packed.s.forEach((stop, i) => calls[stop].push(p, i));
    for (const [, starts] of packed.t) lastMinute = Math.max(lastMinute, starts[starts.length - 1]);
    return {
      index: p,
      route: routes.get(packed.r),
      dir: packed.d,
      headsign: packed.h,
      stops: packed.s,
      noBoarding: new Set(packed.x),
      noAlighting: new Set(packed.e),
      packed,
      runs: null,
    };
  });
  return {
    atlas,
    routes,
    stops,
    stopIds: trips.stops,
    stopIndex,
    places,
    calls,
    patterns,
    firstDay: dayNumber(trips.from),
    services: trips.services.map(([, bits]) => bits),
    agencies: trips.agencies ?? [],
    /** How many days back a trip can still be on the road. */
    spill: Math.ceil(lastMinute / DAY),
    transferRules: null,
    grid: null,
    walks: new Map(),
  };
}

/** @typedef {ReturnType<typeof openNetwork>} Network */

function runsOf(pattern) {
  if (pattern.runs) return pattern.runs;
  const list = pattern.packed.k.map(decodeRun);
  const n = pattern.stops.length;
  const minLeave = Array(n).fill(Infinity);
  const maxLeave = Array(n).fill(-Infinity);
  for (const { leave } of list) {
    for (let i = 0; i < n; i++) {
      minLeave[i] = Math.min(minLeave[i], leave[i]);
      maxLeave[i] = Math.max(maxLeave[i], leave[i]);
    }
  }
  return (pattern.runs = { list, minLeave, maxLeave });
}

/** The services that run on a day (days since 1970). @param {Network} net */
export function servicesOn(net, day) {
  const at = day - net.firstDay;
  const active = new Set();
  if (at >= 0) net.services.forEach((bits, i) => bits[at] === "1" && active.add(i));
  return active;
}

/**
 * Everything the clock decides for one question: now, and which service days
 * are on the road. `shift` turns a pass's own minutes into today's.
 * @param {Network} net
 * @param {Date | number} at
 */
export function clockOn(net, at) {
  const ms = Number(at);
  const { day } = civilTime(ms);
  const origin = serviceOrigin(day);
  const passes = [];
  for (let k = -net.spill; k <= 1; k++) {
    passes.push({
      day: day + k,
      shift: (serviceOrigin(day + k) - origin) / MINUTE_MS,
      services: servicesOn(net, day + k),
    });
  }
  return { ms, day, now: Math.floor((ms - origin) / MINUTE_MS), passes, origin };
}

/** @typedef {{ now: number, origin?: number, passes: Array<{ day: number, shift: number, services: Set<number> }>, day: number }} Clock */

/**
 * `minutes`, moved by the hour on the nights the clocks change, so that its
 * remainder by 1440 is what a clock on the wall shows then.
 * @param {Clock} clock
 * @param {number} minutes
 */
export function wallMinutes(clock, minutes) {
  if (clock.origin === undefined) return minutes;
  const off = civilTime(clock.origin + minutes * MINUTE_MS).minutes - (((minutes % DAY) + DAY) % DAY);
  return minutes + off - DAY * Math.round(off / DAY);
}

/* ------------------------------------------------------------------ board */

/** A stop's own id, its platforms, and the station it belongs to. @param {Stop} stop */
export function platformIds(stop) {
  if (!stop.children?.length) return stop.parent ? [stop.id, stop.parent] : [stop.id];
  return [...new Set([stop.id, ...stop.children, ...(stop.parent ? [stop.parent] : [])])];
}

/**
 * Every line still to leave a stop, each with its next minutes in order.
 *
 * Trips are read, not times: a bus that ends here does not leave here, and one
 * that only lets riders off is no use to someone waiting.
 *
 * Tomorrow's first departure is only told of a line that ran today and has run
 * out. A line that did not run today says nothing about tomorrow.
 *
 * @param {Network} net
 * @param {Stop} stop
 * @param {Clock} clock
 * @param {{ perLine?: number, isClosed?: (routeId: string, stopId: string) => boolean }} [options]
 * @returns {BoardRow[]}
 */
export function boardAt(net, stop, clock, { perLine = 6, isClosed } = {}) {
  const lines = new Map();
  for (const id of platformIds(stop)) {
    const number = net.stopIndex.get(id);
    if (number === undefined) continue;
    const calls = net.calls[number];
    for (let c = 0; c < calls.length; c += 2) {
      const pattern = net.patterns[calls[c]];
      const at = calls[c + 1];
      const { route } = pattern;
      if (!route || at === pattern.stops.length - 1 || pattern.noBoarding.has(at)) continue;
      if (isClosed?.(route.id, id)) continue;
      const headsign = pattern.headsign || route.longName;
      const key = `${route.id}|${headsign}`;
      let line = lines.get(key);
      if (!line) lines.set(key, (line = { route, headsign, minutes: new Set(), ranToday: false, tomorrow: Infinity }));
      const { list } = runsOf(pattern);
      for (const [services, starts, run] of pattern.packed.t) {
        for (const pass of clock.passes) {
          if (!services.some((s) => pass.services.has(s))) continue;
          if (pass.day === clock.day) line.ranToday = true;
          for (let i = 0; i < starts.length; i++) {
            const leave = starts[i] + list[typeof run === "number" ? run : run[i]].leave[at] + pass.shift;
            if (pass.day > clock.day) line.tomorrow = Math.min(line.tomorrow, leave);
            else if (leave >= clock.now) line.minutes.add(leave);
          }
        }
      }
    }
  }
  const rows = [];
  for (const { route, headsign, minutes, ranToday, tomorrow } of lines.values()) {
    const ranOut = minutes.size === 0 && ranToday && Number.isFinite(tomorrow);
    if (minutes.size === 0 && !ranOut) continue;
    const times = ranOut ? [tomorrow] : [...minutes].sort((a, b) => a - b).slice(0, perLine);
    rows.push({
      routeId: route.id,
      shortName: route.shortName,
      color: route.color,
      textColor: route.textColor,
      headsign,
      type: route.type,
      agencyId: route.agencyId,
      depart: times[0],
      wait: times[0] - clock.now,
      times,
      tomorrow: ranOut,
    });
  }
  return rows.sort((a, b) => a.depart - b.depart || a.shortName.localeCompare(b.shortName, "fr"));
}

/** Whether any trip calls at a stop. @param {Network} net @param {Stop} stop */
export function isServed(net, stop) {
  return platformIds(stop).some((id) => net.stopIndex.has(id));
}

/* ---------------------------------------------------------------- walking */

const WALK_METERS_PER_MINUTE = 75;
/** Twenty minutes on foot, to the first stop or from the last. */
export const MAX_ACCESS_METERS = 1500;
/** Between two stops on the way. */
export const MAX_TRANSFER_METERS = 800;
/** Closer than this, the rider is at the stop. */
const AT_STOP_METERS = 40;
/** Off one bus and onto the next, at the least. */
const MIN_CONNECTION = 2;
const MAX_RIDES = 3;

export function metersBetween(a, b) {
  const rad = Math.PI / 180;
  const s =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(s)));
}

function minutesOnFoot(meters) {
  return meters > AT_STOP_METERS ? Math.max(1, Math.round(meters / WALK_METERS_PER_MINUTE)) : 0;
}

const CELL = 0.01; // about 1.1 km north to south, 0.8 km east to west

function stopsNear(net, point, radius) {
  if (!net.grid) {
    net.grid = new Map();
    net.places.forEach((place, i) => {
      if (!place) return;
      const key = `${Math.floor(place.lat / CELL)}|${Math.floor(place.lon / CELL)}`;
      const cell = net.grid.get(key);
      if (cell) cell.push(i);
      else net.grid.set(key, [i]);
    });
  }
  const near = [];
  const dLat = radius / 111_000;
  const dLon = dLat / Math.cos((point.lat * Math.PI) / 180);
  for (let y = Math.floor((point.lat - dLat) / CELL); y <= Math.floor((point.lat + dLat) / CELL); y++) {
    for (let x = Math.floor((point.lon - dLon) / CELL); x <= Math.floor((point.lon + dLon) / CELL); x++) {
      for (const stop of net.grid.get(`${y}|${x}`) ?? []) {
        const meters = metersBetween(point, net.places[stop]);
        if (meters <= radius) near.push({ stop, meters });
      }
    }
  }
  return near;
}

/** transfers.txt: how long the agency says a change takes, and which it says cannot be made. */
function transferRules(net) {
  if (net.transferRules) return net.transferRules;
  const minimum = new Map();
  const forbidden = new Set();
  const named = new Set();
  const partners = new Map();
  for (const row of net.atlas.transfers ?? []) {
    if (typeof row?.from !== "string" || typeof row.to !== "string") continue;
    const key = `${row.from}|${row.to}`;
    named.add(row.from).add(row.to);
    if (Number(row.type) === 3) forbidden.add(key);
    // Rounded up: 90 s is two minutes of a rider's day, not one.
    else if (Number(row.sec) > 0) minimum.set(key, Math.max(minimum.get(key) ?? 0, Math.ceil(Number(row.sec) / 60)));
    if (Number(row.type) !== 3 && row.from !== row.to) partners.set(row.from, [...(partners.get(row.from) ?? []), row.to]);
  }
  return (net.transferRules = { minimum, forbidden, named, partners });
}

/**
 * Minutes from stepping off at one stop to being ready to board at another, or
 * null when the agency says the change cannot be made.
 */
function connection(net, from, to, meters) {
  const rules = transferRules(net);
  const named = (stop) => platformIds(net.places[stop]).filter((id) => rules.named.has(id));
  let least = MIN_CONNECTION;
  for (const x of rules.named.size > 0 ? named(from) : []) {
    for (const y of named(to)) {
      if (rules.forbidden.has(`${x}|${y}`)) return null;
      least = Math.max(least, rules.minimum.get(`${x}|${y}`) ?? 0);
    }
  }
  return Math.max(least, minutesOnFoot(meters));
}

/** Where a rider who steps off at a stop can go and wait, and how long that takes. */
function changesFrom(net, from) {
  let list = net.walks.get(from);
  if (list) return list;
  const here = net.places[from];
  list = [];
  if (here) {
    const near = new Map(stopsNear(net, here, MAX_TRANSFER_METERS).map(({ stop, meters }) => [stop, meters]));
    for (const id of platformIds(here).flatMap((x) => transferRules(net).partners.get(x) ?? [])) {
      const stop = net.stopIndex.get(id);
      if (stop !== undefined && !near.has(stop) && net.places[stop]) near.set(stop, metersBetween(here, net.places[stop]));
    }
    near.set(from, 0);
    for (const [stop, meters] of near) {
      const minutes = connection(net, from, stop, meters);
      if (minutes !== null) list.push({ stop, meters, minutes });
    }
  }
  net.walks.set(from, list);
  return list;
}

/* --------------------------------------------------------------- journeys */

const lineups = new WeakMap();

/** The trips of a pattern that run around `clock`, by the minute they set out. */
function lineupOf(pattern, clock) {
  let ofClock = lineups.get(clock);
  if (!ofClock) lineups.set(clock, (ofClock = new Map()));
  let lineup = ofClock.get(pattern.index);
  if (lineup) return lineup;
  const { maxLeave } = runsOf(pattern);
  const longest = maxLeave[maxLeave.length - 1];
  const trips = [];
  for (const [services, starts, run] of pattern.packed.t) {
    for (const pass of clock.passes) {
      if (!services.some((s) => pass.services.has(s))) continue;
      for (let i = 0; i < starts.length; i++) {
        const start = starts[i] + pass.shift;
        if (start + longest >= clock.now) trips.push([start, typeof run === "number" ? run : run[i]]);
      }
    }
  }
  trips.sort((a, b) => a[0] - b[0]);
  lineup = { starts: trips.map((trip) => trip[0]), runs: trips.map((trip) => trip[1]) };
  ofClock.set(pattern.index, lineup);
  return lineup;
}

/** The first trip to leave stop `at` of a pattern at or after `ready`, before `before`. */
function catchTrip(pattern, clock, at, ready, before) {
  const { starts, runs } = lineupOf(pattern, clock);
  const { list, minLeave, maxLeave } = runsOf(pattern);
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] + maxLeave[at] < ready) lo = mid + 1;
    else hi = mid;
  }
  let best = null;
  let leave = before;
  for (let i = lo; i < starts.length && starts[i] + minLeave[at] < leave; i++) {
    const minute = starts[i] + list[runs[i]].leave[at];
    if (minute >= ready && minute < leave) {
      best = { start: starts[i], run: runs[i], leave: minute };
      leave = minute;
    }
  }
  return best;
}

const lineKey = (route) => `${route.agencyId}|${route.shortName}`;

/** The stops within reach of a place on foot, in metres. At a stop the rider named, there is no walk. */
function onFoot(net, place) {
  const reach = new Map(stopsNear(net, place, MAX_ACCESS_METERS).map(({ stop, meters }) => [stop, meters]));
  const named = place.stopId ? net.stops.get(place.stopId) : undefined;
  for (const id of named ? platformIds(named) : []) {
    const stop = net.stopIndex.get(id);
    if (stop !== undefined) reach.set(stop, 0);
  }
  return reach;
}

/**
 * Round by round: where can the rider be with one ride, with two, with three.
 * Each round boards real trips from where the round before could be ready, so an
 * arrival is the minute that very bus arrives, and a connection is one it makes.
 */
function search(net, { from, to, clock, isClosed, banned, latest }) {
  const count = net.places.length;
  const ready = [new Map()];
  const access = onFoot(net, from);
  const egress = onFoot(net, to);
  for (const [stop, meters] of access) ready[0].set(stop, clock.now + minutesOnFoot(meters));
  if (access.size === 0 || egress.size === 0) return [];

  const bestReady = new Float64Array(count).fill(Infinity);
  const bestArrive = new Float64Array(count).fill(Infinity);
  for (const [stop, minute] of ready[0]) bestReady[stop] = minute;
  let bestEnd = latest;
  const rides = [];
  const changes = [];
  const found = [];

  for (let round = 0; round < MAX_RIDES; round++) {
    const queue = new Map();
    for (const stop of ready[round].keys()) {
      const calls = net.calls[stop];
      for (let c = 0; c < calls.length; c += 2) {
        const at = calls[c + 1];
        if (!(at >= queue.get(calls[c]))) queue.set(calls[c], at);
      }
    }
    const ride = new Map();
    let end = null;
    for (const [p, first] of queue) {
      const pattern = net.patterns[p];
      const { route, stops } = pattern;
      if (!route || banned?.has(lineKey(route))) continue;
      let trip = null;
      let boarded = -1;
      for (let at = first; at < stops.length; at++) {
        const stop = stops[at];
        const closed = isClosed?.(route.id, net.places[stop]?.id);
        if (trip && !closed && !pattern.noAlighting.has(at)) {
          const minute = trip.start + runsOf(pattern).list[trip.run].arrive[at];
          if (minute < bestArrive[stop] && minute < bestEnd) {
            bestArrive[stop] = minute;
            ride.set(stop, { pattern, board: boarded, alight: at, start: trip.start, run: trip.run, arrive: minute });
            if (egress.has(stop)) {
              const total = minute + minutesOnFoot(egress.get(stop));
              if (total < bestEnd) {
                bestEnd = total;
                end = { stop, arrive: total };
              }
            }
          }
        }
        if (closed || at === stops.length - 1 || pattern.noBoarding.has(at)) continue;
        const from = ready[round].get(stop);
        if (from === undefined) continue;
        const leave = trip ? trip.start + runsOf(pattern).list[trip.run].leave[at] : Infinity;
        if (from >= leave) continue;
        const sooner = catchTrip(pattern, clock, at, from, leave);
        if (sooner) {
          trip = sooner;
          boarded = at;
        }
      }
    }
    rides.push(ride);
    if (end) found.push({ round, ...end });
    const next = new Map();
    const change = new Map();
    for (const [stop, { arrive }] of ride) {
      for (const walk of changesFrom(net, stop)) {
        const minute = arrive + walk.minutes;
        if (minute >= bestReady[walk.stop] || minute >= bestEnd) continue;
        bestReady[walk.stop] = minute;
        next.set(walk.stop, minute);
        change.set(walk.stop, { from: stop, meters: walk.meters, minutes: walk.minutes });
      }
    }
    ready.push(next);
    changes.push(change);
    if (next.size === 0) break;
  }

  return found.map(({ round, stop, arrive }) => {
    const legs = [];
    let at = stop;
    for (let r = round; r >= 0; r--) {
      const taken = rides[r].get(at);
      const board = taken.pattern.stops[taken.board];
      legs.unshift({ ...taken, from: board, to: at });
      if (r > 0) {
        const change = changes[r - 1].get(board);
        legs[0].change = change;
        at = change.from;
      } else {
        at = board;
      }
    }
    return { legs, arrive, access: access.get(at), egress: egress.get(stop) };
  });
}

function placeOf(stop) {
  return { lon: stop.lon, lat: stop.lat, name: stop.name, label: stop.name, stopId: stop.id };
}

/**
 * Ways to go by bus, metro or ferry, soonest arrival first.
 *
 * After the best of all, the search runs again without the line it set out on,
 * so that the rider sees the other line at the corner too. An option that takes
 * more than twice as long as the best one is no option.
 *
 * @param {Network} net
 * @param {{ from: Place, to: Place, clock: Clock, options?: number, isClosed?: (routeId: string, stopId: string) => boolean }} query
 * @returns {Journey[]}
 */
export function findJourneys(net, { from, to, clock, options = 4, isClosed }) {
  const journeys = [];
  const banned = new Set();
  let latest = Infinity;
  for (let pass = 0; pass < options; pass++) {
    const found = search(net, { from, to, clock, isClosed, banned, latest });
    if (found.length === 0) break;
    journeys.push(...found);
    const best = Math.min(...journeys.map((journey) => journey.arrive)) - clock.now;
    latest = clock.now + Math.max(2 * best, best + 30);
    for (const { legs } of found) banned.add(lineKey(legs[0].pattern.route));
  }
  const seen = new Set();
  return journeys
    .filter((journey) => journey.arrive <= latest)
    .map((journey) => describeJourney(net, journey, from, to, clock))
    .sort((a, b) => a.arrive - b.arrive || a.transfers - b.transfers || a.walkMeters - b.walkMeters)
    .filter(({ id }) => !seen.has(id) && seen.add(id));
}

function describeJourney(net, { legs: rides, arrive, access, egress }, from, to, clock) {
  const legs = [];
  let walked = 0;
  const walk = (meters, minutes, a, b) => {
    walked += meters;
    legs.push({ kind: "walk", minutes, meters: Math.round(meters), from: a, to: b });
  };
  for (const [i, ride] of rides.entries()) {
    const { route } = ride.pattern;
    const board = placeOf(net.places[ride.from]);
    const alight = placeOf(net.places[ride.to]);
    const depart = ride.start + runsOf(ride.pattern).list[ride.run].leave[ride.board];
    if (i === 0) {
      if (minutesOnFoot(access) > 0) walk(access, minutesOnFoot(access), from, board);
    } else {
      walk(ride.change.meters, ride.change.minutes, placeOf(net.places[ride.change.from]), board);
    }
    legs.push({
      kind: "transit",
      minutes: ride.arrive - depart,
      routeId: route.id,
      shortName: route.shortName,
      color: route.color,
      textColor: route.textColor,
      headsign: ride.pattern.headsign || route.longName,
      type: route.type,
      agencyId: route.agencyId,
      dir: ride.pattern.dir,
      from: board,
      to: alight,
      depart,
      arrive: ride.arrive,
      stopIds: ride.pattern.stops.slice(ride.board, ride.alight + 1).map((stop) => net.stopIds[stop]),
    });
  }
  if (minutesOnFoot(egress) > 0) walk(egress, minutesOnFoot(egress), placeOf(net.places[rides[rides.length - 1].to]), to);
  const transit = legs.filter((leg) => leg.kind === "transit");
  return {
    id: transit.map((leg) => `${leg.routeId}:${leg.from.stopId}:${leg.to.stopId}:${leg.depart}`).join("|"),
    minutes: arrive - clock.now,
    walkMeters: Math.round(walked),
    transfers: rides.length - 1,
    depart: legs[0].kind === "walk" ? clock.now : transit[0].depart,
    arrive,
    legs,
  };
}

/* --------------------------------------------------------------- geometry */

/**
 * The part of a line's drawing that a ride covers, [lon, lat] points.
 *
 * A bus passes some corners twice, so the nearest point to a stop can be on the
 * way back. The ride's stops are matched to the drawing in order, all of them
 * together, for the least total distance. A ride that leaves the drawn course
 * (a short turn, a school variant) is drawn from stop to stop instead.
 *
 * @param {Network} net
 * @param {{ routeId: string, dir: number, stopIds: string[] }} leg
 * @param {(encoded: string) => number[][]} decode
 * @returns {number[][]}
 */
export function ridePath(net, leg, decode) {
  const stops = leg.stopIds.map((id) => net.stops.get(id)).filter(Boolean);
  const straight = stops.map((stop) => [stop.lon, stop.lat]);
  const drawn = net.routes.get(leg.routeId)?.dirs.find((dir) => dir.id === leg.dir);
  if (!drawn?.line || !followsCourse(drawn.stops, leg.stopIds)) return straight;
  const line = decode(drawn.line);
  if (line.length < 2 || stops.length < 2) return straight;
  const cos = Math.cos((stops[0].lat * Math.PI) / 180);
  const gap = (stop, [lon, lat]) => ((lon - stop.lon) * cos) ** 2 + (lat - stop.lat) ** 2;
  let cost = line.map((point) => gap(stops[0], point));
  const came = [];
  for (let s = 1; s < stops.length; s++) {
    const next = Array(line.length);
    const back = Array(line.length);
    let best = 0;
    for (let v = 0; v < line.length; v++) {
      if (cost[v] < cost[best]) best = v;
      next[v] = cost[best] + gap(stops[s], line[v]);
      back[v] = best;
    }
    cost = next;
    came.push(back);
  }
  let last = 0;
  for (let v = 1; v < line.length; v++) if (cost[v] < cost[last]) last = v;
  let first = last;
  for (let s = came.length - 1; s >= 0; s--) first = came[s][first];
  return [straight[0], ...line.slice(first, last + 1), straight[straight.length - 1]];
}

/** Whether a ride calls at the drawn trip's stops, one after the other. */
function followsCourse(course, ride) {
  for (let i = course.indexOf(ride[0]); i !== -1; i = course.indexOf(ride[0], i + 1)) {
    if (ride.every((id, k) => course[i + k] === id)) return true;
  }
  return false;
}
