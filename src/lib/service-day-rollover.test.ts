import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Atlas, Timetable } from "./atlas/types";
import { departuresAtStop } from "./schedule-testkit";
import { activeServiceIndexes } from "./services";
import { minutesOfDay } from "./time";

/*
 * Regression for the post-midnight departure board.
 *
 * GTFS encodes service that runs after midnight as 24:00+ on the PREVIOUS
 * service date (reference/#stop_timestxt): a bus leaving at 00:19 on Tuesday
 * is published as 24:19 against Monday's service_id. A board read at 00:15
 * therefore has to consult yesterday's calendar as well as today's.
 *
 * Reading only today's calendar makes every 24:xx trip invisible at exactly
 * the hour a rider most needs it, and the board then reports the first bus of
 * the coming morning instead. On the Montréal feed that is 7.0% of all stored
 * minutes (290,111 of 4,145,872).
 *
 * The Swift reader never had this bug: TransitSchedule.swift walks
 * `for offset in -3...1` and asks each day's OWN calendar, anchored at local
 * noon minus twelve hours per the GTFS definition. These assertions hold it
 * and the JavaScript readers to the same answer.
 */

const TUESDAY = "20261223";
const SERVICE = "everyday";

/** 00:15 local on the Tuesday, expressed in UTC (Montréal is UTC-5 in December). */
const AT = new Date(Date.UTC(2026, 11, 23, 5, 15));

function atlas(): Atlas {
  return {
    meta: {
      city: "test",
      name: "Test",
      agencyId: "T",
      agencyName: "Test",
      agencyUrl: "",
      timezone: "America/Montreal",
      lang: "fr",
      phone: "",
      updated: TUESDAY,
      start: "20261201",
      end: "20270131",
      version: "1",
      attribution: "",
      licenseUrl: "",
      sourceUrl: "",
      center: [-73.5, 45.5],
      zoom: 12,
      counts: { routes: 1, stops: 1, trips: 2, services: 1, timetableStops: 1 },
    },
    routes: [
      {
        id: "7",
        shortName: "7",
        longName: "Nuit",
        type: 3,
        color: "000000",
        textColor: "FFFFFF",
        agencyId: "T",
        agencyName: "Test",
        dirs: [{ id: 0, headsign: "Nord", line: "7", stops: ["S1"], hops: [] }],
      },
    ],
    stops: [
      {
        id: "S1",
        name: "Arrêt S1",
        lat: 45.5,
        lon: -73.5,
        kind: 0,
        wheel: 0,
        routes: ["7"],
      },
    ],
    // Runs every day of the week, across the whole test window.
    calendar: [{ id: SERVICE, days: [1, 1, 1, 1, 1, 1, 1], start: "20261201", end: "20270131" }],
    exceptions: [],
    transfers: [],
    services: [SERVICE],
  };
}

/*
 * One stop, one route, two published departures on each service date:
 *   t = 1459  -> 24:19, i.e. 00:19 on the following civil day
 *   t =  371  -> 06:11 the same morning
 * Read at 00:15 Tuesday, the rider's next bus is Monday's 24:19 trip, four
 * minutes away. Tuesday's own 06:11 is 356 minutes away.
 */
const timetable: Timetable = {
  S1: [{ r: "7", h: "Nord", d: 0, s: [0], t: [371, 1459] }],
};

/** Yesterday's calendar, stepped on the civil date rather than by 24h of ms. */
function previousDay(date: Date): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  // 17:00 UTC is inside the civil day in Montréal year-round (noon EST, 13:00 EDT).
  return new Date(Date.UTC(y, m, d - 1, 17));
}

describe("post-midnight departures (GTFS 24:00+ on the previous service date)", () => {
  it("reports the 24:19 trip four minutes away, not the 06:11 one 356 minutes away", () => {
    const a = atlas();
    const stop = a.stops[0];
    const now = minutesOfDay(AT);
    assert.equal(now, 15, "fixture must read the board at 00:15 local");

    const today = activeServiceIndexes(a, AT);
    const carriedOver = activeServiceIndexes(a, previousDay(AT));

    const rows = departuresAtStop(a, timetable, stop, now, today, 32, carriedOver);

    assert.ok(rows.length > 0, "a rider at 00:15 must be shown at least one departure");
    assert.equal(
      rows[0].wait,
      4,
      `next departure should be 4 minutes away (Monday's 24:19); got ${rows[0].wait}`,
    );
    assert.equal(rows[0].depart, 19, "24:19 on the previous service date reads as 00:19 today");
  });

  it("still shows the morning service after the carried-over trip", () => {
    const a = atlas();
    const now = minutesOfDay(AT);
    const rows = departuresAtStop(
      a,
      timetable,
      a.stops[0],
      now,
      activeServiceIndexes(a, AT),
      32,
      activeServiceIndexes(a, previousDay(AT)),
    );
    const waits = rows.flatMap((r) => r.times).sort((x, y) => x - y);
    assert.ok(waits.includes(19), "00:19 carried over from yesterday is on the board");
    assert.ok(waits.includes(371), "06:11 from today's own calendar is still on the board");
  });

  it("a carried-over day contributes only its 24:00+ trips, never its daytime ones", () => {
    const a = atlas();
    // Read at 06:30, after the morning bus: yesterday's 06:11 must not reappear.
    const sixThirty = new Date(Date.UTC(2026, 11, 23, 11, 30));
    const rows = departuresAtStop(
      a,
      timetable,
      a.stops[0],
      minutesOfDay(sixThirty),
      activeServiceIndexes(a, sixThirty),
      32,
      activeServiceIndexes(a, previousDay(sixThirty)),
    );
    for (const row of rows) {
      for (const t of row.times) {
        assert.ok(t >= minutesOfDay(sixThirty), `no departure before now on the board, saw ${t}`);
      }
    }
  });
});
