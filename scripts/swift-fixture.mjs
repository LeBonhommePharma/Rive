/**
 * What public/Transit/schedule.js answers, for the Swift port of it to be held to.
 *
 *   node scripts/swift-fixture.mjs             writes native/RiveKit/Fixtures: a small made-up city and
 *                                              its answers. Its dates are fixed, so it never goes stale.
 *   node scripts/swift-fixture.mjs live <dir>  writes <dir>/<city>.json: answers from the data shipped
 *                                              today. scripts/swift-test makes these, and commits none.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { boardAt, clockOn, findJourneys, isServed, openNetwork, platformIds, ridePath } from "../public/Transit/schedule.js";
import { StopTimes, buildPatterns, packTrips, serviceDates } from "./gtfs-trips.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MINUTE_MS = 60_000;

/* ------------------------------------------------------------------ city */

const minutesOf = (text) => Number(text.slice(0, -3)) * 60 + Number(text.slice(-2));
const textOf = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

function every([first, last, step], trip) {
  const trips = [];
  for (let start = minutesOf(first); start <= minutesOf(last); start += step) trips.push(trip((minutes) => textOf(start + minutes)));
  return trips;
}

const STOPS = {
  // A station with three platforms, a short walk apart.
  hub: { lat: 46.8, lon: -71.2, kind: 1, children: ["hub-a", "hub-b", "hub-c"] },
  "hub-a": { lat: 46.8, lon: -71.2, parent: "hub" },
  "hub-b": { lat: 46.8008, lon: -71.2006, parent: "hub" },
  "hub-c": { lat: 46.7994, lon: -71.1995, parent: "hub" },
  w1: { lat: 46.8, lon: -71.26 },
  w2: { lat: 46.8, lon: -71.23 },
  e1: { lat: 46.8, lon: -71.17 },
  e2: { lat: 46.8, lon: -71.14 },
  // Three hundred metres from e2, on another agency's line.
  "e2-other": { lat: 46.8027, lon: -71.14 },
  n1: { lat: 46.83, lon: -71.2 },
  n2: { lat: 46.86, lon: -71.2 },
  // Too far from n2 to walk to unasked, but the agency offers the change.
  "n2-far": { lat: 46.86, lon: -71.175 },
  n3: { lat: 46.9, lon: -71.175 },
  // Half a metre from the point that the loop's drawing has for it.
  s1: { lat: 46.770004, lon: -71.2 },
  s2: { lat: 46.74, lon: -71.2 },
  // A quarter of an hour on foot from s2, which no agency speaks of.
  r1: { lat: 46.74, lon: -71.1855 },
  r2: { lat: 46.7, lon: -71.16 },
  q1: { lat: 46.75, lon: -71.3 },
  q2: { lat: 46.75, lon: -71.27 },
  q3: { lat: 46.75, lon: -71.24 },
  o1: { lat: 46.85, lon: -71.1 },
  lonely: { lat: 46.9, lon: -71.3 },
  x1: { lat: 46.7, lon: -71.35 },
  x2: { lat: 46.7, lon: -71.32 },
  x3: { lat: 46.68, lon: -71.32 },
  x4: { lat: 46.7, lon: -71.29 },
  // Seven hundred metres apart, and one bus calls at all three.
  k1: { lat: 46.65, lon: -71.35 },
  k2: { lat: 46.65, lon: -71.3408 },
  k3: { lat: 46.65, lon: -71.3316 },
  // From either of these two, that bus puts a rider at k6 in the same minute.
  k4: { lat: 46.65, lon: -71.25 },
  k5: { lat: 46.65, lon: -71.2451 },
  k6: { lat: 46.65, lon: -71.2422 },
};

/** Calendars of the first season. The holiday takes weekday service off and puts Sunday's on. */
const CALENDAR = [
  { id: "week", days: [1, 1, 1, 1, 1, 0, 0], start: "20261001", end: "20270331" },
  { id: "sunday", days: [0, 0, 0, 0, 0, 0, 1], start: "20261001", end: "20270331" },
  { id: "daily", days: [1, 1, 1, 1, 1, 1, 1], start: "20261001", end: "20270331" },
];
const HOLIDAY = [
  { id: "week", date: "20261225", type: 2 },
  { id: "sunday", date: "20261225", type: 1 },
];

/** "hub-a 10:00/10:02 x": arrival, departure when it differs, x for no boarding, e for nobody off. */
const TRIPS = [
  ...every(["06:00", "22:00", 30], (t) => ["1", 0, "Est", "week", `w1 ${t(0)}, w2 ${t(6)}, hub-a ${t(13)}/${t(15)}, e1 ${t(21)}, e2 ${t(27)}`]),
  // Same line and direction, but these stop at the station.
  ...every(["06:15", "22:15", 60], (t) => ["1", 0, "Centre", "week", `w1 ${t(0)}, w2 ${t(6)}, hub-a ${t(13)}`]),
  ...every(["08:00", "20:00", 120], (t) => ["1", 0, "Est", "sunday", `w1 ${t(0)}, w2 ${t(5)}, hub-a ${t(11)}, e1 ${t(17)}, e2 ${t(22)}`]),
  // An express: nobody boards at the station or gets off at w2.
  ...every(["07:10", "09:10", 40], (t) => ["1x", 0, "Est express", "week", `w1 ${t(0)}, w2 ${t(4)} e, hub-a ${t(9)} x, e2 ${t(17)}`]),
  ...every(["06:05", "21:05", 20], (t) => ["2", 0, "Nord", "week", `hub-b ${t(0)}, n1 ${t(8)}, n2 ${t(15)}`]),
  ...every(["06:18", "21:18", 60], (t) => ["3", 0, "Sud", "week", `hub-c ${t(0)}, s1 ${t(7)}, s2 ${t(13)}`]),
  ...every(["06:07", "21:07", 60], (t) => ["4", 0, "Plateau", "daily", `n2-far ${t(0)}, n3 ${t(48)}`]),
  ...every(["06:00", "22:00", 30], (t) => ["6", 0, "Rang", "week", `r1 ${t(0)}, r2 ${t(12)}`]),
  // The slow bus of each half hour is overtaken by the next one: in the morning before the second
  // stop, in the afternoon only while that one waits there.
  ...every(["07:00", "20:30", 30], (t) => ["7", 0, "Côte", "week", `q1 ${t(0)}, q2 ${t(20)}, q3 ${t(40)}`]),
  ...every(["07:05", "11:35", 30], (t) => ["7", 0, "Côte", "week", `q1 ${t(0)}, q2 ${t(7)}, q3 ${t(15)}`]),
  ...every(["12:05", "20:35", 30], (t) => ["7", 0, "Côte", "week", `q1 ${t(0)}, q2 ${t(8)}/${t(16)}, q3 ${t(36)}`]),
  // After midnight, and through the hour the clocks change.
  ["N", 0, "Nuit", "daily", "w1 23:55, hub-a 24:05, e2 24:20"],
  ["N", 0, "Nuit", "daily", "w1 24:30, hub-a 24:40, e2 24:55"],
  ["N", 0, "Nuit", "daily", "w1 01:30, hub-a 01:40, e2 01:55"],
  ["N", 0, "Nuit", "daily", "w1 02:30, hub-a 02:40, e2 02:55"],
  ["N", 0, "Nuit", "daily", "w1 03:30, hub-a 03:40, e2 03:55"],
  ["Ns", 0, "Nuit de semaine", "week", "w1 25:00, hub-a 25:10, e2 25:25"],
  // Past the same corners twice.
  ...every(["09:00", "17:00", 60], (t) => ["L", 1, "Boucle", "week", `hub-a ${t(0)}, w2 ${t(6)}, n1 ${t(14)}, w2 ${t(22)}, hub-a ${t(28)}, s1 ${t(36)}`]),
  // From the same stop to the same stop twice in one trip, by two different roads.
  ...every(["09:00", "17:00", 60], (t) => ["8", 0, "Huit", "week", `x1 ${t(0)}, x2 ${t(6)}, x3 ${t(12)}, x1 ${t(20)}, x2 ${t(26)}, x4 ${t(32)}`]),
  ...every(["06:20", "21:20", 30], (t) => ["10", 0, "Cap", "week", `k1 ${t(0)}, k2 ${t(2)}, k3 ${t(4)}, k4 ${t(20)}, k5 ${t(25)}`]),
  // A bus out of the garage, listed as a line. Nobody may get on.
  ["HLP", 0, "", "week", "w1 05:30 x, w2 05:36 x"],
  // More lines at one platform than any board had room for.
  ...Array.from({ length: 45 }, (_, i) => [`${201 + i}`, 0, `Scolaire ${201 + i}`, "week", `hub-b 15:${String(i).padStart(2, "0")}, n1 16:10`]),
];
/** The other agency publishes less far ahead. */
const OTHER_CALENDAR = [{ id: "autre", days: [1, 1, 1, 1, 1, 1, 1], start: "20261012", end: "20261130" }];
const OTHER_TRIPS = every(["06:03", "23:03", 15], (t) => ["o:9", 0, "Rive", "autre", `e2-other ${t(0)}, o1 ${t(11)}`]);
/** Next season: a line and a stop that today's atlas does not know. */
const NEXT_CALENDAR = [{ id: "week", days: [1, 1, 1, 1, 1, 0, 0], start: "20270401", end: "20270630" }];
const NEXT_TRIPS = every(["06:00", "22:00", 30], (t) => ["5", 0, "Quai", "week", `w1 ${t(0)}, hub-a ${t(12)}, quai ${t(20)}`]);
const QUAI = { quai: { lat: 46.81, lon: -71.19 } };

const TRANSFERS = [
  { from: "hub-a", to: "hub-b", type: 2, sec: 270 },
  { from: "hub-a", to: "hub-c", type: 3, sec: 0 },
  { from: "n2", to: "n2-far", type: 2, sec: 0 },
];

const LOOP = [[-71.2, 46.8], [-71.215, 46.801], [-71.23, 46.8], [-71.215, 46.815], [-71.2, 46.83], [-71.214, 46.814], [-71.2301, 46.8001], [-71.216, 46.7995], [-71.2, 46.8001], [-71.2, 46.785], [-71.2, 46.77]];
const EIGHT = [[-71.35, 46.7], [-71.335, 46.71], [-71.32, 46.7], [-71.32, 46.68], [-71.35, 46.68], [-71.35, 46.7], [-71.335, 46.695], [-71.32, 46.7], [-71.29, 46.7]];
const DRAWN = { L: LOOP, 8: EIGHT };

function publication(agency, start, calendar, exceptions, trips, extra = {}) {
  const stopIds = [];
  const stopTimes = new StopTimes(8);
  const numberOf = (id) => (stopIds.includes(id) ? stopIds.indexOf(id) : stopIds.push(id) - 1);
  trips.forEach(([, , , , calls], trip) =>
    calls.split(", ").forEach((call, seq) => {
      const [stop, time, flag] = call.split(" ");
      const [arrive, depart = arrive] = time.split("/").map(minutesOf);
      stopTimes.add(trip, numberOf(stop), seq, arrive, depart, flag === "x", flag === "e");
    }),
  );
  const { patterns } = buildPatterns({
    trips: trips.map(([routeId, dir, headsign, serviceId]) => ({ routeId, dir, headsign, serviceId })),
    stopTimes,
    stopIds,
  });
  return { agency, start, dates: serviceDates(calendar, exceptions), patterns, services: calendar.map((row) => row.id), ...extra };
}

function encodePolyline(points) {
  let text = "";
  let last = [0, 0];
  for (const [lon, lat] of points) {
    const next = [Math.round(lat * 1e5), Math.round(lon * 1e5)];
    next.forEach((value, i) => {
      let rest = (value - last[i]) * 2;
      if (rest < 0) rest = -rest - 1;
      for (; rest >= 32; rest = Math.floor(rest / 32)) text += String.fromCharCode((32 | (rest % 32)) + 63);
      text += String.fromCharCode(rest + 63);
    });
    last = next;
  }
  return text;
}

function decodePolyline(text) {
  const points = [];
  const last = [0, 0];
  for (let i = 0; i < text.length; points.push([last[1] / 1e5, last[0] / 1e5])) {
    for (const axis of [0, 1]) {
      let value = 0;
      for (let scale = 1, more = true; more; scale *= 32) {
        const chunk = text.charCodeAt(i++) - 63;
        value += (chunk % 32) * scale;
        more = chunk >= 32;
      }
      last[axis] += value % 2 === 1 ? -(value + 1) / 2 : value / 2;
    }
  }
  return points;
}

function city() {
  const routeOf = (id, agencyId, trips) => {
    const [, dir, headsign, , calls] = trips.find((trip) => trip[0] === id);
    const stops = calls.split(", ").map((call) => call.split(" ")[0]);
    return {
      id, shortName: id.replace("o:", ""), longName: `Ligne ${id}`, type: 3, color: "#0E7490", textColor: "#FFFFFF", agencyId,
      dirs: [{ id: dir, headsign, line: encodePolyline(DRAWN[id] ?? []), stops }],
    };
  };
  const routesOf = (agencyId, trips) => [...new Set(trips.map((trip) => trip[0]))].map((id) => routeOf(id, agencyId, trips));
  const routes = [...routesOf("AAA", TRIPS), ...routesOf("BBB", OTHER_TRIPS)];
  const stopsOf = (table, lines) =>
    Object.entries(table).map(([id, stop]) => ({
      id, code: id.toUpperCase(), name: `Arrêt ${id}`, agencyId: id === "e2-other" || id === "o1" ? "BBB" : "AAA", kind: 0, wheel: 0, ...stop,
      routes: lines.filter((route) => route.dirs[0].stops.some((at) => [id, ...(stop.children ?? [])].includes(at))).map((route) => route.id),
    }));
  const stops = stopsOf(STOPS, routes);
  const next = routesOf("AAA", NEXT_TRIPS);
  const trips = packTrips(
    [
      publication("AAA", "20261001", CALENDAR, HOLIDAY, TRIPS),
      publication("BBB", "20261012", OTHER_CALENDAR, [], OTHER_TRIPS),
      publication("AAA", "20270401", NEXT_CALENDAR, [], NEXT_TRIPS, { routes: next, stops: stopsOf(QUAI, next) }),
    ],
    { routes, stops },
  );
  const meta = {
    city: "ville", name: "Ville", timezone: "America/Montreal", updated: "20261001", start: "20261001", end: "20270630",
    attribution: "Ville inventée", center: [-71.2, 46.8], build: "ville", agencies: [],
  };
  return { atlas: { meta, routes, stops, transfers: TRANSFERS }, trips: { build: "ville", ...trips } };
}

/* --------------------------------------------------------------- answers */

/** One line of JSON for each question, times in minutes since 1970. */
function answers({ atlas, trips }, { boards, journeys }) {
  const net = openNetwork(atlas, trips);
  const place = (id) => ({ ...net.stops.get(id), stopId: id });
  const minute = (clock, at) => clock.origin / MINUTE_MS + at;
  return {
    boards: boards.map(({ at, stop }) => {
      const clock = clockOn(net, new Date(at));
      const lines = boardAt(net, net.stops.get(stop), clock).map((row) => ({
        route: row.routeId, headsign: row.headsign, departures: row.times.map((time) => minute(clock, time)), tomorrow: row.tomorrow,
      }));
      return { at: new Date(at).toISOString(), stop, served: isServed(net, net.stops.get(stop)), lines };
    }),
    journeys: journeys.map(({ at, from, to }) => {
      const clock = clockOn(net, new Date(at));
      const found = findJourneys(net, { from: place(from), to: place(to), clock }).map((journey) => ({
        arrive: minute(clock, journey.arrive),
        legs: journey.legs.map((leg) =>
          leg.kind === "walk"
            ? { from: leg.from.stopId, to: leg.to.stopId, minutes: leg.minutes, meters: leg.meters }
            : {
                from: leg.from.stopId, to: leg.to.stopId, route: leg.routeId, headsign: leg.headsign,
                depart: minute(clock, leg.depart), arrive: minute(clock, leg.arrive), stops: leg.stopIds,
                path: ridePath(net, leg, decodePolyline),
              },
        ),
      }));
      return { at: new Date(at).toISOString(), from, to, found };
    }),
  };
}

const lines = (rows) => `[\n${rows.map((row) => JSON.stringify(row)).join(",\n")}\n]`;
const textOfAnswers = ({ boards, journeys }) => `{"boards":${lines(boards)},\n"journeys":${lines(journeys)}}\n`;

/** The files under native/RiveKit/Fixtures, by name. */
export function fixture() {
  const { atlas, trips } = city();
  const moments = [
    "2026-10-14T13:59:30Z", // Wednesday 09:59:30: the 10:00 buses are a minute away
    "2026-10-14T14:00:59Z", // 10:00:59: they have not left yet
    "2026-10-14T14:10:00Z", // 10:10: line 8 has left its first stop, and comes by again
    "2026-10-14T18:58:00Z", // school lets out: 45 more lines
    "2026-10-15T02:40:00Z", // 22:40: most lines are done, and run tomorrow
    "2026-10-15T04:20:00Z", // 00:20: last night's service is still out
    "2026-10-17T14:00:00Z", // Saturday: next to nothing
    "2026-10-19T04:30:00Z", // Monday 00:30: the night bus is here, and again in 24 hours to the minute
    "2026-10-19T04:31:00Z", // 00:31: it is back within 24 hours
    "2026-11-01T05:20:00Z", // 01:20, for the first time
    "2026-11-01T06:20:00Z", // 01:20 again
    "2027-03-14T06:45:00Z", // 01:45, and there is no 02:45
    "2026-12-01T17:00:00Z", // the other agency's file is over
    "2026-12-25T17:00:00Z", // a Friday on Sunday's service
    "2027-04-01T03:30:00Z", // the evening before the next season
    "2027-04-01T14:00:00Z", // and its first morning
    "2027-08-01T14:00:00Z", // no file at all
  ];
  const stops = [...atlas.stops, ...trips.stopsExtra].map((stop) => stop.id);
  const pairs = [
    ["w1", "e2"], ["w1", "n2"], ["w1", "s2"], ["w1", "n3"], ["w1", "o1"], ["w2", "e1"], ["hub", "n1"], ["hub-a", "s1"],
    ["e2", "w1"], ["n1", "s1"], ["w1", "quai"], ["lonely", "w1"], ["hub", "r2"], ["q1", "q2"], ["q1", "q3"], ["q2", "q3"], ["x1", "x2"],
    ["k3", "k6"], ["k2", "k4"],
  ];
  const found = answers(
    { atlas, trips },
    {
      boards: moments.flatMap((at) => stops.map((stop) => ({ at, stop }))),
      journeys: moments.flatMap((at) => pairs.map(([from, to]) => ({ at, from, to }))),
    },
  );
  return { "atlas.json": `${JSON.stringify(atlas)}\n`, "trips.json": `${JSON.stringify(trips)}\n`, "answers.json": textOfAnswers(found) };
}

/** A repeatable sample of a shipped city, around `now`. */
function liveAnswers(name, now) {
  const read = (file) => JSON.parse(readFileSync(resolve(ROOT, "public/data", name, file), "utf8"));
  const atlas = read("atlas.json");
  let seed = 20261223;
  const pick = (list) => list[(seed = (seed * 1103515245 + 12345) % 2 ** 31) % list.length];
  const hours = [0, 3, 7, 11, 16, 22].map((hour) => new Date(now + hour * 3_600_000 + 24 * 3_600_000 * (hour % 7)).toISOString());
  const sample = (count, make) => Array.from({ length: count }, make);
  return textOfAnswers(
    answers(
      { atlas, trips: read("trips.json") },
      {
        boards: sample(600, () => ({ at: pick(hours), stop: pick(atlas.stops).id })),
        // The app does not plan a trip from a station to itself.
        journeys: sample(60, () => [pick(atlas.stops), pick(atlas.stops)])
          .filter(([from, to]) => !platformIds(from).some((id) => platformIds(to).includes(id)))
          .map(([from, to]) => ({ at: pick(hours), from: from.id, to: to.id })),
      },
    ),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, dir] = process.argv.slice(2);
  if (mode === "live") {
    mkdirSync(dir, { recursive: true });
    const index = JSON.parse(readFileSync(resolve(ROOT, "public/data/index.json"), "utf8"));
    for (const { city: name } of index.cities) writeFileSync(resolve(dir, `${name}.json`), liveAnswers(name, Date.now()));
  } else {
    const out = resolve(ROOT, "native/RiveKit/Fixtures");
    mkdirSync(out, { recursive: true });
    for (const [name, text] of Object.entries(fixture())) writeFileSync(resolve(out, name), text);
  }
}
