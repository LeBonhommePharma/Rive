/**
 * Holiday service, on the server reader and on the page riders load.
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
import type { Atlas, AtlasStop, Timetable } from "./atlas/types";
import { departuresAtStop, lookupStopIds, planTrip } from "./planner";
import {
  activeServiceIndexes,
  daysUntilService,
  followingServiceIndexes,
  previousServiceIndexes,
} from "./services";

const page = await appPage();

type Calendars = Pick<Atlas, "services" | "calendar" | "exceptions">;
type Row = { routeId: string; headsign: string; depart: number; times: number[] };

const names = (atlas: Calendars, active: Iterable<number>) => [...active].map((i) => atlas.services[i]).sort();

/** The same question put to both readers. They must agree before the answer counts. */
function servicesOn(atlas: Calendars, date: Date): string[] {
  const server = names(atlas, activeServiceIndexes(atlas, date));
  Object.assign(page, { __atlas: atlas, __date: date });
  const app = names(atlas, vm.runInContext("[...activeServiceIndexes(__atlas, __date)]", page) as number[]);
  assert.deepEqual(app, server, `app.js and the server disagree on ${date.toISOString()}`);
  return server;
}

const key = (row: Row) => `${row.routeId}|${row.headsign}`;
const firstByLine = (rows: Row[]) => new Map(rows.map((row) => [key(row), row.depart]));

/** The board at `minute` of the civil day of `date`, from both readers. */
function boards(atlas: Atlas, timetable: Timetable, stop: AtlasStop, date: Date, minute: number) {
  const server = departuresAtStop(
    atlas, timetable, stop, minute,
    activeServiceIndexes(atlas, date), 48, previousServiceIndexes(atlas, date), followingServiceIndexes(atlas, date),
  );
  Object.assign(page, { __atlas: atlas, __timetable: timetable, __stop: stop, __date: date, __now: minute });
  const app = JSON.parse(
    vm.runInContext(
      `JSON.stringify(scheduleAtStop(__atlas, __timetable, __stop, __now, activeServiceIndexes(__atlas, __date),
        previousServiceIndexes(__atlas, __date), followingServiceIndexes(__atlas, __date)))`,
      page,
    ) as string,
  ) as Row[];
  return { server: server as Row[], app };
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
    const atlas = STYLES["swap (STS, STL, RTL)"];
    assert.equal(daysUntilService(atlas, noon("20261224")), 0);
    assert.equal(daysUntilService(atlas, noon("20261225")), 3, "25 December waits for Monday the 28th");
    assert.equal(daysUntilService(atlas, noon("20270215")), null, "past its window nothing is coming");
  });
});

const STOPS: AtlasStop[] = [
  { id: "A", name: "Départ", lat: 45.4, lon: -71.9, kind: 0, wheel: 0, routes: ["1"] },
  { id: "B", name: "Arrivée", lat: 45.4, lon: -71.8, kind: 0, wheel: 0, routes: ["1"] },
];

/** One line. Weekdays 05:40 to 23:10, reduced 07:05 to 19:05. */
function oneLine(calendars: Calendars): { atlas: Atlas; timetable: Timetable } {
  const index = (id: string) => calendars.services.flatMap((name, i) => (name.startsWith(id) ? [i] : []));
  const atlas = {
    meta: { city: "test", name: "Test", timezone: "America/Montreal", ...window },
    routes: [{
      id: "1", shortName: "1", longName: "Un", type: 3, color: "#000000", textColor: "#FFFFFF", agencyId: "T",
      agencyName: "Test", dirs: [{ id: 0, headsign: "Est", line: "", stops: ["A", "B"], hops: [20] }],
    }],
    stops: STOPS, transfers: [], ...calendars,
  } as unknown as Atlas;
  return {
    atlas,
    timetable: {
      A: [
        { r: "1", h: "Est", d: 0, s: index("weekday"), t: [340, 1390] },
        { r: "1", h: "Est", d: 0, s: index("reduced"), t: [425, 1145] },
      ],
    },
  };
}

describe("the first departure tomorrow comes off tomorrow's calendar", () => {
  for (const [style, calendars] of Object.entries(STYLES)) {
    it(`${style}: on the evening of the 23rd it is the reduced 07:05, not the weekday 05:40`, () => {
      const { atlas, timetable } = oneLine(calendars);
      const { server, app } = boards(atlas, timetable, STOPS[0], noon("20261223"), 1400);
      assert.deepEqual(server.map((row) => row.depart), [1440 + 425]);
      assert.deepEqual(app.map((row) => row.depart), [1440 + 425]);
    });

    it(`${style}: on the evening of the 24th there is no bus on the 25th to show`, () => {
      const { atlas, timetable } = oneLine(calendars);
      const { server, app } = boards(atlas, timetable, STOPS[0], noon("20261224"), 1200);
      assert.deepEqual(server, []);
      assert.deepEqual(app, []);
    });

    it(`${style}: before the last trip of the 24th the board is that day's own`, () => {
      const { atlas, timetable } = oneLine(calendars);
      const { server, app } = boards(atlas, timetable, STOPS[0], noon("20261224"), 1100);
      assert.deepEqual(server.map((row) => row.times), [[1145]]);
      assert.deepEqual(app.map((row) => row.times), [[1145]]);
    });

    it(`${style}: the trip planner follows the same rule`, () => {
      const { atlas, timetable } = oneLine(calendars);
      const boardings = (stamp: string, minute: number) => {
        const date = noon(stamp);
        const [active, before, after] = [activeServiceIndexes, previousServiceIndexes, followingServiceIndexes].map(
          (read) => read(atlas, date),
        );
        const place = (stop: AtlasStop) => ({ label: stop.name, lon: stop.lon, lat: stop.lat, stopId: stop.id });
        const server = planTrip(atlas, timetable, place(STOPS[0]), place(STOPS[1]), minute, active, [], before, after);
        Object.assign(page, { __atlas: atlas, __timetable: timetable, __a: STOPS[0], __b: STOPS[1], __now: minute });
        Object.assign(page, { __active: active, __before: before, __after: after });
        const app = JSON.parse(
          vm.runInContext(
            `state.atlas = __atlas; state.timetable = __timetable;
             JSON.stringify(planFromHere({ lon: __a.lon, lat: __a.lat, stopId: __a.id }, __b, __now, __active, __before, __after))`,
            page,
          ) as string,
        ) as typeof server;
        return [server, app].map((trips) =>
          trips.flatMap((trip) => trip.legs.flatMap((leg) => (leg.kind === "transit" ? [leg.depart] : []))),
        );
      };
      assert.deepEqual(boardings("20261223", 1400), [[1440 + 425], [1440 + 425]]);
      assert.deepEqual(boardings("20261224", 1200), [[], []]);
    });
  }

  it("without tomorrow's calendar a board says nothing about tomorrow", () => {
    const { atlas, timetable } = oneLine(STYLES["swap (STS, STL, RTL)"]);
    const active = activeServiceIndexes(atlas, noon("20261223"));
    assert.deepEqual(departuresAtStop(atlas, timetable, STOPS[0], 1400, active), []);
  });
});

describe("the shipped atlases, on the evenings when tomorrow is a different day", () => {
  const read = (city: string, file: string) =>
    JSON.parse(readFileSync(new URL(`../../public/data/${city}/${file}.json`, import.meta.url), "utf8"));
  const cities = (JSON.parse(readFileSync(new URL("../../public/data/index.json", import.meta.url), "utf8")) as {
    cities: Array<{ city: string }>;
  }).cities.map((row) => row.city);
  const DAY = 86_400_000;
  const LATE = 1380; // 23:00
  const EVENINGS = 6;
  const SAMPLED = 60;

  for (const city of cities) {
    it(`${city}: every "tomorrow" on the board is a trip tomorrow's calendar runs`, () => {
      const atlas = read(city, "atlas") as Atlas;
      const timetable = read(city, "timetable") as Timetable;
      const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 10).replaceAll("-", "");
      const evenings: Date[] = [];
      const last = noon(atlas.meta.end).getTime();
      for (let ms = noon(atlas.meta.start).getTime(); ms < last; ms += DAY) {
        const today = servicesOn(atlas, new Date(ms));
        const tomorrow = names(atlas, followingServiceIndexes(atlas, new Date(ms)));
        assert.deepEqual(tomorrow, names(atlas, activeServiceIndexes(atlas, noon(stamp(ms + DAY)))));
        if (today.length > 0 && today.join() !== tomorrow.join()) evenings.push(new Date(ms));
      }
      assert.ok(evenings.length > 0, `${city} runs the same service every single day; this test proves nothing`);
      // The evenings before the thinnest days first: that is where a holiday sits.
      evenings.sort((a, b) => followingServiceIndexes(atlas, a).size - followingServiceIndexes(atlas, b).size);

      const stops = atlas.stops.filter((stop) => (timetable[stop.id]?.length ?? 0) > 0);
      const step = Math.max(1, Math.floor(stops.length / SAMPLED));
      let checked = 0;
      for (const evening of evenings.slice(0, EVENINGS)) {
        const following = followingServiceIndexes(atlas, evening);
        for (let i = 0; i < stops.length; i += step) {
          const { server, app } = boards(atlas, timetable, stops[i], evening, LATE);
          const entries = lookupStopIds(stops[i]).flatMap((id) => timetable[id] ?? []);
          for (const row of [...server, ...app]) {
            // 24:00+ trips of today's own service are not tomorrow's.
            if (row.depart < 1440 || entries.some((e) => e.r === row.routeId && e.t.includes(row.depart))) continue;
            checked += 1;
            assert.ok(
              entries.some(
                (e) => e.r === row.routeId && e.t.includes(row.depart - 1440) && e.s.some((s) => following.has(s)),
              ),
              `${city} ${stops[i].name}: ${key(row)} at ${row.depart - 1440} on ${stamp(evening.getTime() + DAY)} is on no calendar`,
            );
          }
          // Same lines, same first departure, on both readers (each caps its list).
          const [a, b] = [firstByLine(server), firstByLine(app)];
          for (const [line, depart] of b) if (a.has(line)) assert.equal(a.get(line), depart, `${city} ${stops[i].name} ${line}`);
        }
      }
      if (evenings.slice(0, EVENINGS).some((evening) => followingServiceIndexes(atlas, evening).size > 0)) {
        assert.ok(checked > 0, `${city}: no board fell back to tomorrow at 23:00, so nothing was checked`);
      }
    });
  }
});
