/**
 * The schedule engine every reader shares, on small cities whose answers can be
 * worked out by hand. Each city goes through the ingest's own packing first, so
 * the file format is under test along with what reads it.
 *
 * The dates are the fixtures' own. Nothing here reads the clock or the shipped data.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MismatchedFiles,
  boardAt,
  civilTime,
  clockOn,
  dayNumber,
  findJourneys,
  instantOf,
  isServed,
  openNetwork,
  ridePath,
  wallMinutes,
  type Network,
} from "../../public/Transit/schedule.js";
import { StopTimes, buildPatterns, packTrips } from "../../scripts/gtfs-trips.mjs";
import { encodePolyline } from "../../scripts/ingest-gtfs.mjs";
import { decodePolyline } from "./geo";

type Call = [stop: string, arrive: string, depart?: string, rule?: "no boarding" | "no alighting"];
type Trip = { line: string; calls: Call[]; service?: string; headsign?: string; dir?: number };
type City = {
  stops: Record<string, { km: number; north?: number; parent?: string; children?: string[] }>;
  trips: Trip[];
  services?: Record<string, string[]>;
  transfers?: Array<{ from: string; to: string; type: number; sec?: number }>;
  dirs?: Record<string, string[]>;
};

const DAY = "20260915"; // a Tuesday
const minutes = (clock: string) => Number(clock.split(":")[0]) * 60 + Number(clock.split(":")[1]);
const KM = 1 / 111.195; // of latitude

function city({ stops: places, trips, services = { daily: [DAY] }, transfers = [], dirs = {} }: City): Network {
  const ids = Object.keys(places);
  const stopTimes = new StopTimes();
  trips.forEach(({ calls }, t) =>
    calls.forEach(([stop, arrive, depart = arrive, rule], i) =>
      stopTimes.add(t, ids.indexOf(stop), i, minutes(arrive), minutes(depart), rule === "no boarding", rule === "no alighting"),
    ),
  );
  const rows = trips.map(({ line, service = "daily", headsign = `to ${line}`, dir = 0 }) => ({ routeId: line, dir, headsign, serviceId: service }));
  const { patterns } = buildPatterns({ trips: rows, stopTimes, stopIds: ids });
  const where = (id: string) => ({ lat: 46 + (places[id].north ?? 0) * KM, lon: -71 + (places[id].km * KM) / Math.cos((46 * Math.PI) / 180) });
  const atlas = {
    meta: { build: "fixture" },
    services: Object.keys(services),
    transfers,
    stops: ids.map((id) => ({ id, name: id, ...where(id), agencyId: "T", parent: places[id].parent, children: places[id].children, routes: [...new Set(trips.filter(({ calls }) => calls.some(([stop]) => stop === id)).map(({ line }) => line))] })),
    routes: [...new Set(trips.map((trip) => trip.line))].map((id) => {
      const course = dirs[id];
      const line = course ? encodePolyline(course.map((stop) => [where(stop).lon, where(stop).lat])) : "";
      return { id, shortName: id, longName: id, type: 3, color: "#000000", textColor: "#FFFFFF", agencyId: "T", dirs: course ? [{ id: 0, headsign: id, line, stops: course }] : [] };
    }),
  };
  const dates = new Map(Object.entries(services).map(([id, days]) => [id, new Set(days.map(dayNumber))]));
  const packed = packTrips([{ agency: "T", dates, services: atlas.services, patterns }], atlas);
  return openNetwork(atlas, JSON.parse(JSON.stringify({ ...packed, build: "fixture" })));
}

const at = (net: Network, clock: string, day = DAY) => clockOn(net, instantOf(dayNumber(day), minutes(clock)));
const stopOf = (net: Network, id: string) => net.stops.get(id)!;
const placeOf = (net: Network, id: string) => ({ ...stopOf(net, id), stopId: id });
const time = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const board = (net: Network, stop: string, clock: string, day = DAY) =>
  boardAt(net, stopOf(net, stop), at(net, clock, day)).map((row) => `${row.shortName} ${row.times.map(time).join(" ")}`);
/** The soonest journey in words: "A 08:00-08:10, 5 min walk, B 08:20-08:30". */
const trip = (net: Network, from: string, to: string, clock: string, isClosed?: (route: string, stop: string) => boolean) => {
  const [best] = findJourneys(net, { from: placeOf(net, from), to: placeOf(net, to), clock: at(net, clock), isClosed });
  return best?.legs.map((leg) => (leg.kind === "walk" ? `${leg.minutes} min walk` : `${leg.shortName} ${time(leg.depart)}-${time(leg.arrive)}`)).join(", ");
};

describe("the board of a stop", () => {
  it("shows every line that leaves, however many", () => {
    const lines = Array.from({ length: 70 }, (_, i) => `L${i}`);
    const net = city({
      stops: { A: { km: 0 }, B: { km: 5 } },
      trips: lines.map((line, i) => ({ line, calls: [["A", time(600 + i)], ["B", time(620 + i)]] })),
    });
    assert.equal(board(net, "A", "10:00").length, 70);
  });

  it("does not call an arrival a departure", () => {
    const net = city({
      stops: { A: { km: 0 }, B: { km: 5 }, C: { km: 9 } },
      trips: [
        { line: "Ends", calls: [["A", "10:00"], ["B", "10:20"]] },
        { line: "Loop", calls: [["B", "10:05"], ["C", "10:15"], ["B", "10:25"]] },
        { line: "Drops", calls: [["A", "10:00"], ["B", "10:30", "10:30", "no boarding"], ["C", "10:40"]] },
      ],
    });
    assert.deepEqual(board(net, "B", "09:00"), ["Loop 10:05"]);
    assert.ok(isServed(net, stopOf(net, "B")));
    assert.ok(!isServed(net, { id: "nowhere", name: "", lon: 0, lat: 0 }));
  });

  it("keeps a bus up for the whole of its minute", () => {
    const net = city({ stops: { A: { km: 0 }, B: { km: 5 } }, trips: [{ line: "1", calls: [["A", "10:00"], ["B", "10:20"]] }] });
    const second = (s: number) => clockOn(net, instantOf(dayNumber(DAY), 600) + s * 1000);
    assert.equal(boardAt(net, stopOf(net, "A"), second(59))[0].wait, 0);
    assert.deepEqual(boardAt(net, stopOf(net, "A"), second(60)), []);
  });

  it("shows a station's platforms together, from any of them", () => {
    const net = city({
      stops: { S: { km: 0, children: ["P1", "P2"] }, P1: { km: 0, parent: "S" }, P2: { km: 0.05, parent: "S" }, Z: { km: 9 } },
      trips: [{ line: "1", calls: [["P1", "10:00"], ["Z", "10:20"]] }, { line: "2", calls: [["P2", "10:05"], ["Z", "10:25"]] }],
    });
    assert.deepEqual(board(net, "S", "09:55"), ["1 10:00", "2 10:05"]);
    assert.deepEqual(board(net, "P1", "09:55"), ["1 10:00"]);
  });

  it("leaves out the lines a detour takes away from a stop", () => {
    const net = city({
      stops: { A: { km: 0 }, B: { km: 5 } },
      trips: ["1", "2"].map((line) => ({ line, calls: [["A", "10:00"], ["B", "10:20"]] as Call[] })),
    });
    const rows = boardAt(net, stopOf(net, "A"), at(net, "09:00"), { isClosed: (route, stop) => route === "1" && stop === "A" });
    assert.deepEqual(rows.map((row) => row.shortName), ["2"]);
  });

  it("asks the times of one city of that city, though another was asked at the same instant", () => {
    const build = (depart: string) => city({ stops: { A: { km: 0 }, B: { km: 9 } }, trips: [{ line: "1", calls: [["A", depart], ["B", "11:00"]] }] });
    const [one, other] = [build("10:00"), build("10:30")];
    const clock = at(one, "09:50");
    const leaves = (net: Network) => findJourneys(net, { from: placeOf(net, "A"), to: placeOf(net, "B"), clock })[0].depart;
    assert.deepEqual([leaves(one), leaves(other)].map(time), ["10:00", "10:30"]);
  });
});

it("a board stops short of the same time tomorrow", () => {
  const net = city({
    stops: { A: { km: 0 }, B: { km: 5 } },
    services: { daily: ["20260914", DAY, "20260916"] },
    trips: ["24:30", "25:10"].map((clock) => ({ line: "Night", calls: [["A", clock], ["B", "25:40"]] as Call[] })),
  });
  assert.deepEqual(board(net, "A", "00:20"), ["Night 00:30 01:10"], "and not 00:30 01:10 00:30 01:10");
  const [late] = boardAt(net, stopOf(net, "A"), at(net, "01:20"));
  assert.deepEqual([late.times.map(time), late.tomorrow], [["24:30", "25:10"], false], "twenty-three hours from now, on tonight's own service");
  const [gone] = boardAt(net, stopOf(net, "A"), at(net, "00:35", "20260917"));
  assert.equal(gone.times.map(time).join(), "01:10");
});

describe("the hours after midnight", () => {
  const night = city({
    stops: { A: { km: 0 }, B: { km: 5 } },
    trips: [
      { line: "Night", calls: [["A", "25:10"], ["B", "25:30"]] },
      { line: "Long", calls: [["A", "48:30"], ["B", "48:50"]] },
      { line: "Dawn", calls: [["A", "05:00"], ["B", "05:20"]] },
    ],
  });

  it("belong to the service of the day before, or of the day before that", () => {
    assert.deepEqual(board(night, "A", "00:20", "20260916"), ["Night 01:10"]);
    assert.deepEqual(board(night, "A", "00:10", "20260917"), ["Long 00:30"]);
    assert.deepEqual(board(night, "A", "01:00", "20260917"), []);
  });

  it("are a plan's hours too", () => {
    const [ride] = findJourneys(night, { from: placeOf(night, "A"), to: placeOf(night, "B"), clock: at(night, "01:05", "20260916") });
    assert.deepEqual([time(ride.depart), time(ride.arrive), ride.minutes], ["01:10", "01:30", 25]);
  });

  it("show what a clock shows on the nights the clocks change", () => {
    const net = city({
      stops: { A: { km: 0 }, B: { km: 5 } },
      services: { daily: ["20261031", "20261101", "20270313", "20270314"] },
      trips: [
        { line: "Late", calls: [["A", "26:30"], ["B", "26:50"]] },
        { line: "Day", calls: [["A", "08:00"], ["B", "08:20"]] },
      ],
    });
    const seen = (day: string, clock: string) => {
      const now = at(net, clock, day);
      return boardAt(net, stopOf(net, "A"), now).map((row) => `${row.shortName} ${time(wallMinutes(now, row.depart) % 1440)} in ${row.wait}`);
    };
    // 2:30 does not exist on 14 March: twenty-six and a half hours after midnight, clocks say 3:30.
    assert.deepEqual(seen("20270314", "01:00"), ["Late 03:30 in 90", "Day 08:00 in 360"]);
    // On 1 November 1:30 comes twice: they say 1:30, for the second time.
    assert.deepEqual(seen("20261101", "00:30"), ["Late 01:30 in 120", "Day 08:00 in 510"]);
    // From the evening before, through the change, tomorrow's 8:00 is 8:00.
    assert.deepEqual(seen("20270313", "20:00"), ["Late 03:30 in 390", "Day 08:00 in 660"]);
  });

  it("are read off a clock and put back on it", () => {
    const back = (day: string, clock: string) => {
      const { day: on, minutes: m } = civilTime(instantOf(dayNumber(day), minutes(clock)));
      return `${on - dayNumber(day)} ${time(m)}`;
    };
    for (const day of ["20260915", "20261101", "20270314"]) for (const clock of ["00:00", "00:59", "03:00", "12:00", "23:59"]) assert.equal(back(day, clock), `0 ${clock}`);
    assert.equal(back("20270314", "02:30"), "0 03:30", "a time the clocks skip is an hour later");
    assert.equal(back("20261101", "01:30"), "0 01:30");
  });
});

describe("journeys", () => {
  it("arrive when that very bus arrives, not when an average one would", () => {
    const net = city({
      stops: { A: { km: 0 }, B: { km: 5 }, C: { km: 10 } },
      trips: [
        { line: "1", calls: [["A", "08:00"], ["B", "08:30"], ["C", "09:05"]] },
        { line: "1", calls: [["A", "22:00"], ["B", "22:12"], ["C", "22:25"]] },
      ],
    });
    assert.equal(trip(net, "A", "C", "07:55"), "1 08:00-09:05");
    assert.equal(trip(net, "A", "C", "21:55"), "1 22:00-22:25");
  });

  it("take the bus that gets there first, not the one that leaves first", () => {
    const net = city({
      stops: { A: { km: 0 }, B: { km: 5 }, C: { km: 10 } },
      trips: [
        { line: "1", calls: [["A", "08:00"], ["B", "08:40"], ["C", "09:20"]] },
        { line: "1", calls: [["A", "08:10"], ["B", "08:20"], ["C", "08:30"]] },
      ],
    });
    assert.equal(trip(net, "A", "C", "08:00"), "1 08:10-08:30");
    assert.equal(trip(net, "B", "C", "08:00"), "1 08:20-08:30");
  });

  it("only board a bus that goes there, where it lets riders on and off", () => {
    const stops = { A: { km: 0 }, B: { km: 5 }, C: { km: 10 }, D: { km: 15 } };
    const short = { line: "1", calls: [["A", "08:00"], ["B", "08:10"]] as Call[] };
    const full = { line: "1", calls: [["A", "08:30"], ["B", "08:40"], ["C", "08:50"]] as Call[] };
    assert.equal(trip(city({ stops, trips: [short, full] }), "A", "C", "07:55"), "1 08:30-08:50", "the 08:00 turns back at B");
    const express: Trip = { line: "X", calls: [["A", "08:00"], ["C", "08:10", "08:10", "no alighting"], ["D", "08:20"]] };
    assert.equal(trip(city({ stops, trips: [express, full] }), "A", "C", "07:55"), "1 08:30-08:50", "the X does not let anybody off at C");
  });

  it("change where the agency allows it, and leave the time it asks for", () => {
    const stops = { A: { km: 0 }, X: { km: 5 }, B: { km: 10 } };
    const trips: Trip[] = [
      { line: "1", calls: [["A", "08:00"], ["X", "08:10"]] },
      ...["08:11", "08:12", "08:30"].map((clock) => ({ line: "2", calls: [["X", clock], ["B", time(minutes(clock) + 10)]] as Call[] })),
    ];
    assert.equal(trip(city({ stops, trips }), "A", "B", "07:55"), "1 08:00-08:10, 2 min walk, 2 08:12-08:22");
    const rule = (type: number, sec?: number) => trip(city({ stops, trips, transfers: [{ from: "X", to: "X", type, sec }] }), "A", "B", "07:55");
    assert.equal(rule(2, 610), "1 08:00-08:10, 11 min walk, 2 08:30-08:40", "610 seconds are eleven minutes");
    assert.equal(rule(3), undefined);
  });

  it("change three times over, on foot between two of them", () => {
    const net = city({
      stops: { A: { km: 0 }, X: { km: 5 }, Y: { km: 5.9 }, Z: { km: 10 }, B: { km: 15 } },
      trips: [
        { line: "1", calls: [["A", "08:00"], ["X", "08:10"]] },
        { line: "2", calls: [["Y", "08:20"], ["Z", "08:30"]] },
        { line: "2", calls: [["Y", "08:25"], ["Z", "08:35"]] },
        { line: "3", calls: [["Z", "08:40"], ["B", "08:50"]] },
      ],
    });
    assert.equal(trip(net, "A", "B", "07:55"), "1 08:00-08:10, 12 min walk, 2 08:25-08:35, 2 min walk, 3 08:40-08:50");
  });

  it("walk to the stop before they wait at it", () => {
    const net = city({
      stops: { Home: { km: 0 }, A: { km: 0.375 }, B: { km: 9 } },
      trips: ["08:02", "08:20"].map((clock) => ({ line: "1", calls: [["A", clock], ["B", "08:40"]] as Call[] })),
    });
    assert.equal(trip(net, "Home", "B", "08:00"), "5 min walk, 1 08:20-08:40");
  });

  it("walk no further than the bus makes them, to board it, to change to it and from where it lets them off", () => {
    const towards = (calls: Call[]) => ({ line: "1", calls });
    const boarding = city({
      stops: { P: { km: 0 }, Q: { km: 0.7 }, Home: { km: 1.4 }, B: { km: 9 } },
      trips: [towards([["P", "08:20"], ["Q", "08:22"], ["Home", "08:24"], ["B", "08:40"]])],
    });
    assert.equal(trip(boarding, "Home", "B", "08:00"), "1 08:24-08:40", "not nineteen minutes back to P for the same bus");
    assert.equal(trip(boarding, "Q", "B", "08:00"), "1 08:22-08:40");

    const changing = city({
      stops: { A: { km: 0 }, X: { km: 5 }, W: { km: 6 }, B: { km: 12 } },
      trips: [towards([["A", "08:00"], ["X", "08:10"]]), { line: "2", calls: [["W", "08:30"], ["X", "08:33"], ["B", "08:50"]] }],
    });
    assert.equal(trip(changing, "A", "B", "07:55"), "1 08:00-08:10, 2 min walk, 2 08:33-08:50", "not thirteen minutes to W");

    const leaving = city({
      stops: { A: { km: 0 }, Y: { km: 5 }, Z: { km: 5.375 }, Home: { km: 5.6 } },
      trips: [towards([["A", "08:00"], ["Y", "08:10"], ["Z", "08:15"]])],
    });
    assert.equal(trip(leaving, "A", "Home", "07:55"), "1 08:00-08:15, 3 min walk", "at 08:18 either way");
  });

  it("go round a stop a detour has closed", () => {
    const net = city({
      stops: { A: { km: 0 }, B: { km: 5 }, C: { km: 5.5 } },
      trips: [{ line: "1", calls: [["A", "08:00"], ["B", "08:10"], ["C", "08:12"]] }],
    });
    assert.equal(trip(net, "A", "B", "07:55"), "1 08:00-08:10");
    assert.equal(trip(net, "A", "B", "07:55", (_, stop) => stop === "B"), "1 08:00-08:12, 7 min walk");
  });

  it("find the soonest arrival there is, on cities made at random", () => {
    let seed = 20261223;
    const next = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
    let found = 0;
    for (let round = 0; round < 120; round++) {
      const names = Array.from({ length: 12 }, (_, i) => `S${i}`);
      const stops = Object.fromEntries(names.map((id) => [id, { km: next(120) / 10, north: next(80) / 10 }]));
      const trips: Trip[] = [];
      for (let line = 0; line < 7; line++) {
        const course = names.toSorted(() => next(3) - 1).slice(0, 3 + next(4));
        for (let run = 0; run < 4; run++) {
          let clock = 480 + next(90);
          trips.push({ line: `L${line}`, calls: course.map((stop) => [stop, time((clock += 1 + next(12))), time((clock += next(3)))]) });
        }
      }
      const transfers = Array.from({ length: 6 }, () => ({ from: names[next(12)], to: names[next(12)], type: next(3) === 0 ? 3 : 2, sec: 60 * next(15) }));
      const net = city({ stops, trips, transfers });
      const [from, to] = [names[next(12)], names[next(12)]];
      if (from === to || !isServed(net, stopOf(net, from)) || !isServed(net, stopOf(net, to))) continue;
      const journeys = findJourneys(net, { from: placeOf(net, from), to: placeOf(net, to), clock: at(net, "08:00") });
      const best = soonest(net, trips, transfers, from, to, 480);
      assert.equal(journeys[0]?.arrive ?? Infinity, best, `city ${round}, ${from} to ${to}`);
      if (best < Infinity) found += 1;
      for (const { legs, arrive } of journeys) {
        let ready = 480;
        for (const leg of legs) {
          if (leg.kind === "walk") ready += leg.minutes;
          else {
            assert.ok(leg.depart >= ready, `city ${round}: boards at ${time(leg.depart)}, ready at ${time(ready)}`);
            ready = leg.arrive;
          }
        }
        assert.equal(ready, arrive);
      }
    }
    assert.ok(found > 30, `only ${found} of the random cities had a journey in them`);
  });
});

/** The soonest arrival with at most three rides, by trying every trip from every stop. Slow, and too plain to be wrong. */
function soonest(net: Network, trips: Trip[], transfers: NonNullable<City["transfers"]>, from: string, to: string, now: number): number {
  const meters = (a: string, b: string) => {
    const [p, q] = [stopOf(net, a), stopOf(net, b)];
    const rad = Math.PI / 180;
    const h = Math.sin(((q.lat - p.lat) * rad) / 2) ** 2 + Math.cos(p.lat * rad) * Math.cos(q.lat * rad) * Math.sin(((q.lon - p.lon) * rad) / 2) ** 2;
    return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
  };
  const walk = (a: string, b: string) => (a === b ? 0 : meters(a, b) > 40 ? Math.max(1, Math.round(meters(a, b) / 75)) : 0);
  const near = (a: string, b: string) => a === b || meters(a, b) <= 1500;
  const served = [...net.stopIndex.keys()] as string[];
  let ready = new Map(served.filter((stop) => near(from, stop)).map((stop) => [stop, now + walk(from, stop)]));
  let best = Infinity;
  for (let ride = 0; ride < 3; ride++) {
    const off = new Map<string, number>();
    for (const { calls } of trips) {
      calls.forEach(([stop, arrive, depart = arrive], i) => {
        if (!(minutes(depart) >= (ready.get(stop) ?? Infinity))) return;
        for (const [later, reach] of calls.slice(i + 1)) off.set(later, Math.min(off.get(later) ?? Infinity, minutes(reach)));
      });
    }
    ready = new Map();
    for (const [stop, arrive] of off) {
      if (near(stop, to)) best = Math.min(best, arrive + walk(stop, to));
      for (const other of served) {
        const rules = transfers.filter((row) => row.from === stop && row.to === other);
        if (rules.some((row) => row.type === 3)) continue;
        if (!near(stop, other) && !rules.some(() => stop !== other)) continue;
        const wait = Math.max(2, walk(stop, other), ...rules.map((row) => (row.sec ?? 0) / 60));
        ready.set(other, Math.min(ready.get(other) ?? Infinity, arrive + wait));
      }
    }
  }
  return best;
}

describe("the drawing of a ride", () => {
  const calls = (...stops: string[]): Call[] => stops.map((stop, i) => [stop, time(600 + i * 5)]);
  const names = (net: Network, line: number[][]) =>
    line.map(([lon, lat]) => [...net.stops.values()].find((stop) => Math.abs(stop.lon - lon) < 2e-5 && Math.abs(stop.lat - lat) < 2e-5)?.id ?? "?").join(" ");
  const draw = (net: Network, ...stopIds: string[]) => names(net, ridePath(net, { routeId: "1", dir: 0, stopIds }, decodePolyline));

  it("follows the line between the two stops", () => {
    const course = ["A", "B", "C", "D"];
    const net = city({ stops: { A: { km: 0 }, B: { km: 1, north: 1 }, C: { km: 2 }, D: { km: 3 } }, trips: [{ line: "1", calls: calls(...course) }], dirs: { 1: course } });
    assert.equal(draw(net, "B", "C"), "B C");
    assert.equal(draw(net, ...course), "A B C D");
    assert.equal(draw(net, "A", "C"), "A C", "a run that skips a stop leaves the drawn course");
  });

  it("knows the first pass of a loop from the second", () => {
    const course = ["A", "B", "C", "A2", "D"];
    const net = city({
      stops: { A: { km: 0 }, B: { km: 1 }, C: { km: 1, north: 1 }, A2: { km: 0 }, D: { km: 0, north: -1 } },
      trips: [{ line: "1", calls: calls(...course) }],
      dirs: { 1: course },
    });
    assert.equal(draw(net, "A2", "D").split(" ").length, 2);
    assert.equal(draw(net, "A", "B", "C", "A2").split(" ").length, 4);
  });

  it("knows which time this is, on a course that passes the same two stops twice", () => {
    const course = ["A", "B", "C", "D", "E", "B", "C", "F"];
    const net = city({
      stops: { A: { km: 0 }, B: { km: 2 }, C: { km: 5 }, D: { km: 5, north: 3 }, E: { km: 2, north: 3 }, F: { km: 8 }, G: { km: 3.5 } },
      trips: [{ line: "1", calls: calls(...course) }],
      dirs: { 1: course },
    });
    // Out by the north side of the block, and again by the south side.
    const spot = (id: string, north = 0) => [stopOf(net, id).lon, stopOf(net, id).lat + north];
    const [between, north, south] = [spot("G"), spot("G", 0.005), spot("G", -0.005)];
    const line = [spot("A"), spot("B"), north, spot("C"), spot("D"), spot("E"), spot("B"), south, spot("C"), spot("F")];
    const side = (clock: string) => {
      const [journey] = findJourneys(net, { from: placeOf(net, "B"), to: placeOf(net, "C"), clock: at(net, clock) });
      const ride = journey.legs.find((leg) => leg.kind === "transit")!;
      return ridePath(net, ride, () => line)[1][1] > between[1] ? "north" : "south";
    };
    assert.deepEqual([side("10:00"), side("10:20")], ["north", "south"]);
  });
});

it("a bus on its way to the garage is not a line, nor is one that never runs", () => {
  const net = city({
    stops: { A: { km: 0 }, B: { km: 5 }, Garage: { km: 9 } },
    trips: [
      { line: "1", calls: [["A", "10:00"], ["B", "10:20"]] },
      { line: "In", calls: [["B", "10:20", "10:20", "no boarding"], ["Garage", "10:30", "10:30", "no boarding"]] },
      { line: "Out", calls: [["Garage", "09:50", "09:50", "no alighting"], ["A", "10:00", "10:00", "no alighting"]] },
      { line: "Never", calls: [["A", "11:00"], ["B", "11:20"]], service: "over" },
    ],
    services: { daily: [DAY], over: [] },
  });
  assert.deepEqual(net.atlas.routes.map((route: { id: string }) => route.id), ["1"]);
  assert.deepEqual(net.atlas.stops.map((stop: { id: string; routes: string[] }) => `${stop.id} ${stop.routes}`), ["A 1", "B 1", "Garage "]);
  assert.equal(net.stops.get("A"), net.atlas.stops[0], "one stop, however it is found");
});

it("two files of two different builds are not one city", () => {
  const net = city({ stops: { A: { km: 0 }, B: { km: 5 } }, trips: [{ line: "1", calls: [["A", "10:00"], ["B", "10:20"]] }] });
  const trips = { v: 1, from: DAY, services: [], stops: [], patterns: [] };
  assert.throws(() => openNetwork(net.atlas, { ...trips, build: "older" }), MismatchedFiles);
  assert.throws(() => openNetwork(net.atlas, { ...trips, v: 2, build: "fixture" }), /unknown trips\.json format/);
});
