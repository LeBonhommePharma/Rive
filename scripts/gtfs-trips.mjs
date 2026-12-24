/**
 * Every trip an agency publishes, small enough to send to a phone.
 * Import-safe: no network, no writes.
 *
 * `timetable.json` lists, for each stop, the minutes at which something leaves.
 * It cannot say which bus that is: when it arrives further on, whether it goes
 * to the rider's stop at all, or whether it even leaves (the last stop of a trip
 * has a time too). `trips.json` keeps the trips themselves.
 *
 *   from      first date of the calendars below, YYYYMMDD
 *   services  [id, calendar]. Character i of a calendar is "1" when the service
 *             runs on `from` + i days. calendar.txt and calendar_dates.txt are
 *             already applied, so nobody downstream has to agree on how.
 *   agencies  [{ id, start, end }] first and last date with a trip on it
 *   stops     stop ids, which the patterns point into
 *   patterns  trips of one route and direction, with one headsign, that serve
 *             the same stops in the same order
 *     r, d, h  route id, direction, headsign
 *     s        stops
 *     x, e     positions where nobody may board (x) or get off (e), when any
 *     k        run times. "0213" is the minutes from each stop to the next, one
 *              base-36 digit each, or "0,40,3" when one does not fit a digit.
 *              After a "|", the minutes the vehicle waits at each stop.
 *     t        [services, starts, run]. A trip leaves its first stop at `starts`
 *              minutes into the service day, 1440 and up after midnight, and
 *              runs to `k[run]`. `run` is a list when the trips differ.
 *   routes, stopsExtra   what the atlas beside this file does not hold: the
 *             lines and stops of a publication that is not in force today.
 */

const DAY_MS = 86_400_000;

/** YYYYMMDD to days since 1970. */
export function utcDay(stamp) {
  return Date.UTC(Number(stamp.slice(0, 4)), Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8))) / DAY_MS;
}

/** Days since 1970 to YYYYMMDD. */
export function stampOf(day) {
  return new Date(day * DAY_MS).toISOString().slice(0, 10).replaceAll("-", "");
}

/**
 * The dates each service runs, both GTFS files applied.
 * @returns {Map<string, Set<number>>} service id to days since 1970
 */
export function serviceDates(calendar, exceptions) {
  const dates = new Map();
  const of = (id) => {
    let set = dates.get(id);
    if (!set) dates.set(id, (set = new Set()));
    return set;
  };
  for (const row of calendar) {
    if (!/^\d{8}$/.test(row.start) || !/^\d{8}$/.test(row.end)) continue;
    const set = of(row.id);
    const last = utcDay(row.end);
    // 1970-01-01 was a Thursday; days[0] is Monday.
    for (let day = utcDay(row.start); day <= last; day += 1) if (row.days[(day + 3) % 7] === 1) set.add(day);
  }
  for (const row of exceptions) {
    if (!/^\d{8}$/.test(row.date)) continue;
    if (row.type === 1) of(row.id).add(utcDay(row.date));
    else if (row.type === 2) of(row.id).delete(utcDay(row.date));
  }
  return dates;
}

const NO_TIME = -1;
const NO_BOARDING = 1;
const NO_ALIGHTING = 2;

/** stop_times.txt in columns: Montréal has about ten million rows. */
export class StopTimes {
  constructor(capacity = 1 << 16) {
    this.size = 0;
    this.trip = new Int32Array(capacity);
    this.stop = new Int32Array(capacity);
    this.seq = new Int32Array(capacity);
    this.arrive = new Int16Array(capacity);
    this.depart = new Int16Array(capacity);
    this.flags = new Uint8Array(capacity);
  }

  /** `arrive` and `depart` are minutes into the service day, null where the agency left them blank. */
  add(trip, stop, seq, arrive, depart, noBoarding = false, noAlighting = false) {
    if (this.size === this.trip.length) {
      for (const name of ["trip", "stop", "seq", "arrive", "depart", "flags"]) {
        const wider = new this[name].constructor(this.size * 2);
        wider.set(this[name]);
        this[name] = wider;
      }
    }
    const i = this.size++;
    this.trip[i] = trip;
    this.stop[i] = stop;
    this.seq[i] = seq;
    this.arrive[i] = arrive ?? NO_TIME;
    this.depart[i] = depart ?? NO_TIME;
    this.flags[i] = (noBoarding ? NO_BOARDING : 0) | (noAlighting ? NO_ALIGHTING : 0);
  }

  /** Row numbers of each trip in stop order, without assuming the file is sorted. */
  *byTrip(tripCount) {
    const starts = new Int32Array(tripCount + 1);
    for (let i = 0; i < this.size; i++) starts[this.trip[i] + 1] += 1;
    for (let t = 0; t < tripCount; t++) starts[t + 1] += starts[t];
    const order = new Int32Array(this.size);
    const next = starts.slice();
    for (let i = 0; i < this.size; i++) order[next[this.trip[i]]++] = i;
    for (let t = 0; t < tripCount; t++) {
      const rows = order.subarray(starts[t], starts[t + 1]);
      if (rows.length === 0) continue;
      rows.sort((a, b) => this.seq[a] - this.seq[b] || a - b);
      yield [t, rows];
    }
  }
}

/**
 * GTFS lets an agency leave the times of minor stops blank; filling them in is
 * the reader's job. Spread evenly between the timed stops on either side.
 * Edits both arrays. Returns false when the first or last stop has no time:
 * then there is nothing to spread between.
 */
export function fillBlankTimes(arrive, depart) {
  const n = arrive.length;
  for (let i = 0; i < n; i++) {
    if (arrive[i] === NO_TIME) arrive[i] = depart[i];
    if (depart[i] === NO_TIME) depart[i] = arrive[i];
  }
  if (n === 0 || arrive[0] === NO_TIME || arrive[n - 1] === NO_TIME) return false;
  for (let i = 1; i < n; i++) {
    if (arrive[i] !== NO_TIME) continue;
    let j = i;
    while (arrive[j] === NO_TIME) j += 1;
    const from = depart[i - 1];
    const step = (arrive[j] - from) / (j - i + 1);
    for (let k = i; k < j; k++) arrive[k] = depart[k] = Math.round(from + step * (k - i + 1));
    i = j;
  }
  return true;
}

function digits(values) {
  return values.every((v) => v < 36) ? values.map((v) => v.toString(36)).join("") : values.join(",");
}

/** Minutes between stops, and minutes waited at them. See `k` above. */
export function encodeRun(arrive, depart) {
  const hops = [];
  const waits = [];
  for (let i = 0; i < arrive.length; i++) {
    hops.push(i === 0 ? 0 : depart[i] - depart[i - 1]);
    waits.push(depart[i] - arrive[i]);
  }
  return waits.some((w) => w !== 0) ? `${digits(hops)}|${digits(waits)}` : digits(hops);
}

/** The start minutes a frequencies.txt row stands for. `end` itself is not one of them. */
export function frequencyStarts({ startSec, endSec, headwaySec }) {
  const starts = [];
  if (!(headwaySec > 0)) return starts;
  for (let t = startSec; t < endSec; t += headwaySec) starts.push(Math.floor(t / 60 + 0.5));
  return starts;
}

/**
 * Group trips into patterns.
 *
 * @param {object} input
 * @param {Array<{routeId: string, dir: number, headsign: string, serviceId: string, frequencies?: object[]}>} input.trips
 * @param {StopTimes} input.stopTimes  trip and stop columns index `trips` and `stopIds`
 * @param {string[]} input.stopIds
 * @returns {{patterns: object[], skipped: {untimed: number, short: number, disordered: number}}}
 *   Patterns still name stops and services by id; `packTrips` numbers them.
 */
export function buildPatterns({ trips, stopTimes, stopIds }) {
  const patterns = new Map();
  const skipped = { untimed: 0, short: 0, disordered: 0 };
  for (const [t, rows] of stopTimes.byTrip(trips.length)) {
    const trip = trips[t];
    if (!trip) continue;
    const arrive = Array.from(rows, (i) => stopTimes.arrive[i]);
    const depart = Array.from(rows, (i) => stopTimes.depart[i]);
    if (rows.length < 2) {
      skipped.short += 1;
      continue;
    }
    if (!fillBlankTimes(arrive, depart)) {
      skipped.untimed += 1;
      continue;
    }
    // Time running backwards is a typing error in one trip. Guessing which of
    // the two times is wrong would invent a bus, so that trip is left out.
    if (arrive.some((a, i) => a > depart[i] || (i > 0 && a < depart[i - 1]))) {
      skipped.disordered += 1;
      continue;
    }
    const stops = Array.from(rows, (i) => stopIds[stopTimes.stop[i]]);
    const flagged = (bit) => Array.from(rows).flatMap((row, i) => (stopTimes.flags[row] & bit ? [i] : []));
    const x = flagged(NO_BOARDING);
    const e = flagged(NO_ALIGHTING);
    const key = JSON.stringify([trip.routeId, trip.dir, trip.headsign, stops, x, e]);
    let pattern = patterns.get(key);
    if (!pattern) {
      pattern = { key, r: trip.routeId, d: trip.dir, h: trip.headsign, stops, x, e, runs: new Map(), services: new Map() };
      patterns.set(key, pattern);
    }
    const run = encodeRun(arrive, depart);
    let runIndex = pattern.runs.get(run);
    if (runIndex === undefined) pattern.runs.set(run, (runIndex = pattern.runs.size));
    let departures = pattern.services.get(trip.serviceId);
    if (!departures) pattern.services.set(trip.serviceId, (departures = new Map()));
    const starts = trip.frequencies ? trip.frequencies.flatMap(frequencyStarts) : [depart[0]];
    for (const start of starts) departures.set(`${start} ${runIndex}`, [start, runIndex]);
  }
  return { patterns: [...patterns.values()], skipped };
}

/**
 * What the committed files still know about the days before `until`, the first
 * day of an agency's new publication.
 *
 * A file at a fixed address is replaced as a whole, and the new one often starts
 * tomorrow, or next season. RTC puts tomorrow's file up at 18:30 the evening
 * before: taken alone, it would erase the rest of tonight.
 *
 * @returns {object | null} a publication for `packTrips`, null when nothing is owed
 */
export function carriedOver({ trips, atlas, agency, from, until }) {
  if (!trips || !atlas || !(from < until)) return null;
  const routes = new Map([...(atlas.routes ?? []), ...(trips.routes ?? [])].map((route) => [route.id, route]));
  const stops = new Map([...(atlas.stops ?? []), ...(trips.stopsExtra ?? [])].map((stop) => [stop.id, stop]));
  const first = utcDay(trips.from);
  const lo = utcDay(from);
  const hi = utcDay(until);
  const dates = new Map();
  // A service id can stand twice, once for each publication. Its index is what tells them apart.
  const nameOf = (index) => `${trips.services[index][0]}\t${index}`;
  trips.services.forEach(([, bits], index) => {
    const days = new Set();
    for (let day = Math.max(lo, first); day < hi && day - first < bits.length; day += 1) if (bits[day - first] === "1") days.add(day);
    if (days.size > 0) dates.set(nameOf(index), days);
  });
  const patterns = [];
  const usedStops = new Set();
  for (const pattern of trips.patterns) {
    if (routes.get(pattern.r)?.agencyId !== agency) continue;
    const services = new Map();
    for (const [indexes, starts, run] of pattern.t) {
      for (const index of indexes) {
        if (!dates.has(nameOf(index))) continue;
        const departures = services.get(nameOf(index)) ?? new Map();
        starts.forEach((start, i) => {
          const r = Array.isArray(run) ? run[i] : run;
          departures.set(`${start} ${r}`, [start, r]);
        });
        services.set(nameOf(index), departures);
      }
    }
    if (services.size === 0) continue;
    const ids = pattern.s.map((i) => trips.stops[i]);
    for (const id of ids) usedStops.add(id);
    const x = pattern.x ?? [];
    const e = pattern.e ?? [];
    patterns.push({
      key: JSON.stringify([pattern.r, pattern.d, pattern.h, ids, x, e]),
      r: pattern.r,
      d: pattern.d,
      h: pattern.h,
      stops: ids,
      x,
      e,
      runs: new Map(pattern.k.map((run, i) => [run, i])),
      services,
    });
  }
  if (patterns.length === 0) return null;
  const usedRoutes = [...new Set(patterns.map((pattern) => pattern.r))].map((id) => routes.get(id));
  for (const dir of usedRoutes.flatMap((route) => route.dirs)) for (const id of dir.stops) usedStops.add(id);
  return {
    agency,
    start: stampOf(Math.min(...[...dates.values()].flatMap((days) => [...days]))),
    dates,
    patterns,
    routes: usedRoutes,
    stops: [...usedStops].map((id) => stops.get(id)).filter(Boolean),
  };
}

/**
 * STTR numbers its stops afresh each season: `1` in the autumn file is `0:1` in
 * the winter one. The code is what is printed on the pole, so a stop the atlas
 * does not know, with the same agency and code as exactly one it does, is that stop.
 * @returns {Map<string, string>} stop id to the atlas's id
 */
function stopTwins(publications, atlasStops) {
  const known = new Set(atlasStops.map((stop) => stop.id));
  const byCode = new Map();
  for (const stop of atlasStops) {
    if (!stop.code) continue;
    const key = `${stop.agencyId}|${stop.code}`;
    byCode.set(key, byCode.has(key) ? null : stop.id);
  }
  const twins = new Map();
  for (const stop of publications.flatMap((publication) => publication.stops ?? [])) {
    const twin = stop.code && !known.has(stop.id) ? byCode.get(`${stop.agencyId}|${stop.code}`) : null;
    if (twin) twins.set(stop.id, twin);
  }
  return twins;
}

/**
 * One city's trips.json out of its agencies' publications.
 *
 * Around a change of file an agency has two publications. Both go in, each
 * keeping only its own dates: the later one takes over on the day it starts. The
 * evening before a change the board then knows tomorrow's first bus, and after
 * midnight it still knows yesterday's last.
 *
 * @param {Array<{agency: string, start?: string, dates: Map<string, Set<number>>, patterns: object[],
 *   services?: string[], routes?: object[], stops?: object[]}>} publications  in the atlas's own order
 *   first; `start` is the first day the publication is in force
 * @param {{routes: Array<{id: string}>, stops: Array<{id: string, agencyId?: string, code?: string}>}} atlas
 */
export function packTrips(publications, atlas) {
  const atlasRoutes = new Set(atlas.routes.map((route) => route.id));
  const sameStop = stopTwins(publications, atlas.stops);
  const services = [];
  const serviceIndex = new Map();
  const calendars = [];
  const agencies = new Map();
  let first = Infinity;
  let last = -Infinity;

  publications.forEach((publication, p) => {
    const starts = publication.start ? utcDay(publication.start) : -Infinity;
    // Two files that start on the same day: the one the atlas shows is the one that counts.
    const rivals = publications
      .map((other, o) => ({ day: other.start ? utcDay(other.start) : -Infinity, agency: other.agency, first: o < p }))
      .filter((other) => other.agency === publication.agency && (other.day > starts || (other.day === starts && other.first)))
      .map((other) => other.day);
    const until = Math.min(Infinity, ...rivals);
    const alone = !publications.some((other, o) => o !== p && other.agency === publication.agency);
    const used = new Set(publication.patterns.flatMap((pattern) => [...pattern.services.keys()]));
    // The atlas's own service order first, so an index means the same in both files.
    for (const id of [...(publication.services ?? []), ...used]) {
      const key = `${p}|${id}`;
      if (serviceIndex.has(key)) continue;
      serviceIndex.set(key, services.length);
      const days = [...(publication.dates.get(id) ?? [])].filter((day) => alone || (day >= starts && day < until));
      services.push(id.split("\t")[0]);
      calendars.push(new Set(days));
      if (!used.has(id)) continue;
      for (const day of days) {
        first = Math.min(first, day);
        last = Math.max(last, day);
        const span = agencies.get(publication.agency) ?? { start: day, end: day };
        agencies.set(publication.agency, { start: Math.min(span.start, day), end: Math.max(span.end, day) });
      }
    }
  });
  if (!Number.isFinite(first)) throw new Error("no trip runs on any date");

  const stops = [];
  const stopIndex = new Map();
  const numberOf = (own) => {
    const id = sameStop.get(own) ?? own;
    let i = stopIndex.get(id);
    if (i === undefined) stopIndex.set(id, (i = stops.push(id) - 1));
    return i;
  };

  const packed = [];
  publications.forEach((publication, p) => {
    const ordered = [...publication.patterns].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const pattern of ordered) {
      const groups = new Map();
      for (const [id, departures] of pattern.services) {
        const index = serviceIndex.get(`${p}|${id}`);
        if (calendars[index].size === 0) continue; // never runs: a season that is over, or superseded
        const list = [...departures.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        const key = list.map((pair) => pair.join(" ")).join(",");
        const group = groups.get(key);
        if (group) group.services.push(index);
        else groups.set(key, { services: [index], list });
      }
      if (groups.size === 0) continue;
      const runs = [...pattern.runs.keys()];
      const live = new Map();
      const runOf = (old) => {
        if (!live.has(old)) live.set(old, live.size);
        return live.get(old);
      };
      const t = [...groups.values()]
        .map((group) => ({ ...group, services: group.services.sort((a, b) => a - b) }))
        .sort((a, b) => a.services[0] - b.services[0])
        .map(({ services: s, list }) => {
          const indexes = list.map(([, run]) => runOf(run));
          return [s, list.map(([start]) => start), indexes.every((run) => run === indexes[0]) ? indexes[0] : indexes];
        });
      packed.push({
        r: pattern.r,
        d: pattern.d,
        h: pattern.h,
        s: pattern.stops.map(numberOf),
        ...(pattern.x.length ? { x: pattern.x } : {}),
        ...(pattern.e.length ? { e: pattern.e } : {}),
        k: [...live.keys()].map((old) => runs[old]),
        t,
      });
    }
  });

  const routesUsed = new Set(packed.map((pattern) => pattern.r));
  const extras = (list, known, wanted) => {
    const out = new Map();
    for (const item of list) if (!known.has(item.id) && wanted(item)) out.set(item.id, item);
    return [...out.values()];
  };
  const routes = extras(publications.flatMap((p) => p.routes ?? []), atlasRoutes, (route) => routesUsed.has(route.id)).map((route) => ({
    ...route,
    dirs: route.dirs.map((dir) => ({ ...dir, stops: dir.stops.map((id) => sameStop.get(id) ?? id) })),
  }));
  const drawn = new Set(routes.flatMap((route) => route.dirs.flatMap((dir) => dir.stops)));
  const atlasStops = new Set(atlas.stops.map((stop) => stop.id));
  const stopsExtra = extras(publications.flatMap((p) => p.stops ?? []), atlasStops, (stop) => stopIndex.has(stop.id) || drawn.has(stop.id));

  return {
    v: 1,
    from: stampOf(first),
    services: services.map((id, i) => {
      let bits = "";
      for (let day = first; day <= last; day += 1) bits += calendars[i].has(day) ? "1" : "0";
      return [id, bits.replace(/0+$/, "")];
    }),
    agencies: [...agencies].map(([id, { start, end }]) => ({ id, start: stampOf(start), end: stampOf(end) })),
    stops,
    patterns: packed,
    ...(routes.length ? { routes } : {}),
    ...(stopsExtra.length ? { stopsExtra } : {}),
  };
}
