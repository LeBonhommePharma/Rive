/**
 * Holiday service: what the ingest writes, what the board and the planner say.
 *
 * GTFS keeps the weekly pattern in calendar.txt and the exceptions to it in
 * calendar_dates.txt (1 adds a service to a date, 2 removes it). The seven
 * agencies here say "Christmas" in three different ways, seen in their feeds on
 * 2026-12-23:
 *
 *   swap       STS, STL, RTL   the weekday service is removed on the date and a
 *                              reduced one added. STS adds nothing on 25
 *                              December and 1 January: no buses at all.
 *   dated      STM             each holiday has its own calendar.txt rows, good
 *                              for that one date.
 *   dates only RTC, STLévis,   calendar.txt is empty. Every service day of the
 *              STTR            season is an added date.
 *
 * The other half is the evening before. A line that has run out shows its first
 * trip tomorrow, and that used to be today's first trip plus 24 hours. On 24
 * December in Sherbrooke it promised a 25 December bus that does not run.
 *
 * Dates are pinned only in the fixtures. The checks on the shipped atlases take
 * their dates from the atlases, so a refresh cannot make them stale.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";
import { appPage } from "./app-page-testkit";
import type { Atlas, AtlasStop } from "./atlas/types";
import { boardAt, clockOn, dayNumber, instantOf, isServed, openNetwork, platformIds, servicesOn as fileServicesOn, type Network } from "../../public/Transit/schedule.js";
import { packTrips, serviceDates, stampOf } from "../../scripts/gtfs-trips.mjs";
import { departuresAtStop, planTrip } from "./planner";
import { daysUntilService } from "./schedule-testkit";
import {
  activeServiceIndexes,
  followingServiceIndexes,
} from "./services";

const page = await appPage();

type Calendars = Pick<Atlas, "services" | "calendar" | "exceptions">;

const names = (atlas: Calendars, active: Iterable<number>) => [...active].map((i) => atlas.services[i]).sort();

/**
 * The same question put to both readers of a calendar: `services.ts`, which asks
 * about one date, and the ingest, which writes every date out. They were written
 * apart, and must agree before the answer counts.
 */
function servicesOn(atlas: Calendars, date: Date): string[] {
  const one = names(atlas, activeServiceIndexes(atlas, date));
  const day = Math.floor(date.getTime() / 86_400_000);
  const written = serviceDates(atlas.calendar, atlas.exceptions) as Map<string, Set<number>>;
  const all = [...written].flatMap(([id, days]) => (days.has(day) ? [id] : [])).sort();
  assert.deepEqual(all, one, `the ingest and services.ts disagree on ${date.toISOString()}`);
  return one;
}

const noon = (stamp: string) =>
  new Date(Date.UTC(Number(stamp.slice(0, 4)), Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8)), 17));

const WEEKDAYS = [1, 1, 1, 1, 1, 0, 0];
const NEVER = [0, 0, 0, 0, 0, 0, 0];
const window = { start: "20261201", end: "20270131" };
const on = (id: string, ...dates: string[]) => dates.map((date) => ({ id, date, type: 1 }));
const off = (id: string, ...dates: string[]) => dates.map((date) => ({ id, date, type: 2 }));

/** Thursday 24 December runs "reduced", Friday 25 runs nothing, Monday 28 is ordinary. */
const STYLES: Record<string, Calendars> = {
  "swap (STS, STL, RTL)": {
    services: ["weekday", "reduced"],
    calendar: [{ id: "weekday", days: WEEKDAYS, ...window }, { id: "reduced", days: NEVER, ...window }],
    exceptions: [...off("weekday", "20261224", "20261225"), ...on("reduced", "20261224")],
  },
  "dated rows (STM)": {
    services: ["weekday", "reduced", "weekday-after"],
    calendar: [
      { id: "weekday", days: WEEKDAYS, start: "20261201", end: "20261223" },
      { id: "reduced", days: [0, 0, 0, 1, 0, 0, 0], start: "20261224", end: "20261224" },
      { id: "weekday-after", days: WEEKDAYS, start: "20261228", end: "20270131" },
    ],
    exceptions: [],
  },
  "dates only (RTC, STLévis, STTR)": {
    services: ["weekday", "reduced"],
    calendar: [],
    exceptions: [...on("weekday", "20261222", "20261223", "20261228"), ...on("reduced", "20261224")],
  },
};

describe("holiday calendars, in each way the agencies publish them", () => {
  for (const [style, atlas] of Object.entries(STYLES)) {
    it(style, () => {
      assert.deepEqual(servicesOn(atlas, noon("20261223")), ["weekday"], "the 23rd is an ordinary Wednesday");
      assert.deepEqual(servicesOn(atlas, noon("20261224")), ["reduced"], "the 24th is a Thursday on reduced service");
      assert.deepEqual(servicesOn(atlas, noon("20261225")), [], "nothing runs on the 25th");
      assert.equal(servicesOn(atlas, noon("20261228")).length, 1, "the 28th is ordinary again");
    });
  }

  it("a day with no service is told apart from a feed that has run out", () => {
    const net = oneLine(STYLES["swap (STS, STL, RTL)"]!);
    assert.equal(daysUntilService(net, noon("20261224")), 0);
    assert.equal(daysUntilService(net, noon("20261225")), 3, "25 December waits for Monday the 28th");
    assert.equal(daysUntilService(net, noon("20270215")), null, "past its window nothing is coming");
  });
});

const STOPS: AtlasStop[] = [
  { id: "A", name: "Départ", lat: 45.4, lon: -71.9, kind: 0, wheel: 0, routes: ["1"] },
  { id: "B", name: "Arrivée", lat: 45.4, lon: -71.8, kind: 0, wheel: 0, routes: ["1"] },
];

/** One line. Weekdays 05:40 to 23:10, reduced 07:05 to 19:05. Written by the ingest, opened by the engine. */
function oneLine(calendars: Calendars): Network {
  const atlas = {
    meta: { city: "test", name: "Test", timezone: "America/Montreal", build: "one-line", ...window },
    routes: [{
      id: "1", shortName: "1", longName: "Un", type: 3, color: "#000000", textColor: "#FFFFFF", agencyId: "T",
      agencyName: "Test", dirs: [{ id: 0, headsign: "Est", line: "", stops: ["A", "B"], hops: [20] }],
    }],
    stops: STOPS, transfers: [], ...calendars,
  } as unknown as Atlas;
  const leaving = (id: string) => (id.startsWith("weekday") ? [340, 1390] : [425, 1145]);
  const pattern = {
    key: "1", r: "1", d: 0, h: "Est", stops: ["A", "B"], x: [], e: [], runs: new Map([["0k", 0]]),
    services: new Map(calendars.services.map((id) => [id, new Map(leaving(id).map((start) => [`${start} 0`, [start, 0]]))])),
  };
  const dates = serviceDates(calendars.calendar, calendars.exceptions) as Map<string, Set<number>>;
  const trips = packTrips([{ agency: "T", dates, services: calendars.services, patterns: [pattern] }], atlas);
  return openNetwork(atlas, { ...trips, v: 1, build: "one-line" });
}

/** The clock at `minute` of a date. */
const at = (net: Network, stamp: string, minute: number) => clockOn(net, instantOf(dayNumber(stamp), minute));

describe("the first departure tomorrow comes off tomorrow's calendar", () => {
  for (const [style, calendars] of Object.entries(STYLES)) {
    const net = oneLine(calendars);
    const board = (stamp: string, minute: number) => departuresAtStop(net, STOPS[0], at(net, stamp, minute));

    it(`${style}: on the evening of the 23rd it is the reduced 07:05, not the weekday 05:40`, () => {
      const rows = board("20261223", 1400);
      assert.deepEqual(rows.map((row) => row.depart), [1440 + 425]);
      assert.equal(rows[0].tomorrow, true);
    });

    it(`${style}: on the evening of the 24th there is no bus on the 25th to show`, () => {
      assert.deepEqual(board("20261224", 1200), []);
    });

    it(`${style}: before the last trip of the 24th the board is that day's own`, () => {
      assert.deepEqual(board("20261224", 1100).map((row) => row.times), [[1145]]);
    });

    it(`${style}: the trip planner follows the same rule, on the server and on the page`, () => {
      const boardings = (stamp: string, minute: number) => {
        const clock = at(net, stamp, minute);
        const place = (stop: AtlasStop) => ({ label: stop.name, lon: stop.lon, lat: stop.lat, stopId: stop.id });
        const server = planTrip(net, place(STOPS[0]), place(STOPS[1]), clock);
        Object.assign(page, { __net: net, __from: place(STOPS[0]), __to: STOPS[1], __clock: clock });
        const app = JSON.parse(
          vm.runInContext("state.net = __net; state.atlas = __net.atlas; JSON.stringify(planFromHere(__from, __to, __clock))", page) as string,
        ) as typeof server;
        return [server, app].map((trips) =>
          trips.flatMap((trip) => trip.legs.flatMap((leg) => (leg.kind === "transit" ? [leg.depart] : []))),
        );
      };
      assert.deepEqual(boardings("20261223", 1400), [[1440 + 425], [1440 + 425]]);
      assert.deepEqual(boardings("20261224", 1200), [[], []]);
    });
  }
});

describe("the shipped files, on the evenings when tomorrow is a different day", () => {
  const read = (city: string, file: string) =>
    JSON.parse(readFileSync(new URL(`../../public/data/${city}/${file}.json`, import.meta.url), "utf8"));
  const cities = (JSON.parse(readFileSync(new URL("../../public/data/index.json", import.meta.url), "utf8")) as {
    cities: Array<{ city: string }>;
  }).cities.map((row) => row.city);
  const LATE = 1380; // 23:00
  const EVENINGS = 6;
  const SAMPLED = 60;

  for (const city of cities) {
    it(`${city}: the board's "tomorrow" is each run-out line's first trip on tomorrow's calendar`, () => {
      const atlas = read(city, "atlas") as Atlas;
      const net = openNetwork(atlas, read(city, "trips"));
      // atlas.json holds one publication an agency. trips.json also holds the one
      // before or after it, on dates only that one can speak for.
      const own = atlas.services.length;
      const evenings: Array<{ day: number; today: Set<number>; following: Set<number> }> = [];
      for (let day = dayNumber(atlas.meta.start); day < dayNumber(atlas.meta.end); day += 1) {
        const [today, tomorrow] = [day, day + 1].map((d) => fileServicesOn(net, d));
        if ([...today, ...tomorrow].some((service) => service >= own)) continue;
        const [checkedToday, following] = [activeServiceIndexes, followingServiceIndexes].map((ask) => ask(atlas, noon(stampOf(day))));
        assert.deepEqual(names(atlas, today), names(atlas, checkedToday), `${city} on ${stampOf(day)}`);
        assert.deepEqual(names(atlas, tomorrow), names(atlas, following), `${city} on the day after ${stampOf(day)}`);
        if (today.size > 0 && names(atlas, today).join() !== names(atlas, tomorrow).join()) evenings.push({ day, today, following });
      }
      if (evenings.length === 0) return; // one day left of a publication, or its successor already here
      // The evenings before the thinnest days first: that is where a holiday sits.
      evenings.sort((a, b) => a.following.size - b.following.size);

      // Every trip written out call by call, with none of the engine's shortcuts.
      const calls = new Map<string, Array<{ line: string; services: number[]; minutes: number[] }>>();
      for (const { route, headsign, packed } of net.patterns) {
        const runs = packed.k.map((run: string) => {
          const [hops] = run.split("|");
          let at = 0;
          return (hops.includes(",") ? hops.split(",").map(Number) : [...hops].map((digit) => parseInt(digit, 36))).map((hop) => (at += hop));
        });
        packed.s.slice(0, -1).forEach((stop: number, i: number) => {
          if (packed.x?.includes(i)) return;
          const id = net.stopIds[stop];
          if (!calls.has(id)) calls.set(id, []);
          for (const [services, starts, run] of packed.t as Array<[number[], number[], number | number[]]>) {
            const minutes = starts.map((start, j) => start + runs[Array.isArray(run) ? run[j] : run][i]);
            calls.get(id)!.push({ line: `${route?.id}|${headsign || route?.longName}`, services, minutes });
          }
        });
      }
      const leaving = (stop: AtlasStop, running: Set<number>) => {
        const out: Record<string, number[]> = {};
        for (const call of platformIds(stop).flatMap((id) => calls.get(id) ?? [])) {
          if (call.services.some((service) => running.has(service))) (out[call.line] ??= []).push(...call.minutes);
        }
        return out;
      };

      const stops = atlas.stops.filter((stop) => isServed(net, stop));
      const step = Math.max(1, Math.floor(stops.length / SAMPLED));
      for (const { day, today, following } of evenings.slice(0, EVENINGS)) {
        const clock = clockOn(net, instantOf(day, LATE));
        const shift = clock.passes[clock.passes.length - 1].shift; // 1440, but for the nights the clocks change
        for (let i = 0; i < stops.length; i += step) {
          const ran = leaving(stops[i], today);
          const next = leaving(stops[i], following);
          const expected = Object.entries(next)
            .filter(([line]) => ran[line] && Math.max(...ran[line]) < clock.now)
            .map(([line, minutes]) => [line, Math.min(...minutes) + shift]);
          const shown = boardAt(net, stops[i], clock).filter((row) => row.tomorrow);
          assert.deepEqual(
            Object.fromEntries(shown.map((row) => [`${row.routeId}|${row.headsign}`, row.depart]).sort()),
            Object.fromEntries(expected.sort()),
            `${city} ${stops[i].name}, the evening of ${stampOf(day)}`,
          );
        }
      }
    });
  }
});
