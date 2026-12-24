import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Atlas, Place, Timetable } from "./atlas/types";
import { planTrip } from "./schedule-testkit";

/*
 * Regression for the boarding minute on a walk-then-ride itinerary.
 *
 * planTrip searched for the next departure from `now`, then clamped the result
 * with Math.max(now + walk, departure). When the first bus leaves before the
 * rider can reach the stop, the clamp names a boarding minute at which no bus
 * is scheduled: the itinerary shows the rider catching a bus that has already
 * gone, and understates the arrival by the difference.
 *
 * The second leg of a transfer itinerary always searched from arriveA + 2 and
 * so never had the defect; only the first leg did.
 */

const NOW = 480; // 08:00
const WALK_MINUTES = 8; // 600 m at the repo's 75 m/min
const GONE = 483; // 08:03 — the rider cannot be at the stop before 08:08
const CATCHABLE = 500; // 08:20
const RIDE = 15;

/** 600 m east of `from` at latitude 45.5, inside nearbyStops' 700 m radius. */
const S1_LON = -73.5 + 600 / 78_000;
/** ~5 km further east, so riding beats the 2800 m walk option. */
const S2_LON = S1_LON + 5_000 / 78_000;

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
      updated: "20261223",
      start: "20261201",
      end: "20270131",
      version: "1",
      attribution: "",
      licenseUrl: "",
      sourceUrl: "",
      center: [-73.5, 45.5],
      zoom: 12,
      counts: { routes: 1, stops: 2, trips: 2, services: 1, timetableStops: 1 },
    },
    routes: [
      {
        id: "9",
        shortName: "9",
        longName: "Est",
        type: 3,
        color: "000000",
        textColor: "FFFFFF",
        agencyId: "T",
        agencyName: "Test",
        dirs: [{ id: 0, headsign: "Est", line: "9", stops: ["S1", "S2"], hops: [RIDE] }],
      },
    ],
    stops: [
      { id: "S1", name: "Départ", lat: 45.5, lon: S1_LON, kind: 0, wheel: 0, routes: ["9"] },
      { id: "S2", name: "Arrivée", lat: 45.5, lon: S2_LON, kind: 0, wheel: 0, routes: ["9"] },
    ],
    calendar: [{ id: "everyday", days: [1, 1, 1, 1, 1, 1, 1], start: "20261201", end: "20270131" }],
    exceptions: [],
    transfers: [],
    services: ["everyday"],
  };
}

const timetable: Timetable = {
  S1: [{ r: "9", h: "Est", d: 0, s: [0], t: [GONE, CATCHABLE] }],
};

const from: Place = { label: "Chez moi", lon: -73.5, lat: 45.5 };
const to: Place = { label: "Bureau", lon: S2_LON, lat: 45.5 };

describe("walk-then-ride boarding minute", () => {
  it("boards a bus the rider can actually reach, not one that has already gone", () => {
    const trips = planTrip(atlas(), timetable, from, to, NOW, new Set([0]));
    const ride = trips.flatMap((t) => t.legs).find((leg) => leg.kind === "transit");
    assert.ok(ride && ride.kind === "transit", "a transit itinerary should be offered");

    const walk = trips.flatMap((t) => t.legs).find((leg) => leg.kind === "walk");
    assert.ok(walk && walk.kind === "walk", "the itinerary should start with a walk to the stop");
    assert.equal(walk.minutes, WALK_MINUTES, "fixture must put the stop an 8 minute walk away");

    assert.ok(
      ride.depart >= NOW + WALK_MINUTES,
      `boarding at ${ride.depart} is before the rider can reach the stop at ${NOW + WALK_MINUTES}`,
    );
    assert.equal(ride.depart, CATCHABLE, `should board the 08:20, got ${ride.depart}`);
  });

  it("names a boarding minute that is a real scheduled departure", () => {
    const trips = planTrip(atlas(), timetable, from, to, NOW, new Set([0]));
    const published = new Set(timetable.S1[0].t);
    for (const trip of trips) {
      for (const leg of trip.legs) {
        if (leg.kind !== "transit") continue;
        assert.ok(
          published.has(leg.depart),
          `boarding minute ${leg.depart} is not in the published timetable ${[...published]}`,
        );
      }
    }
  });

  it("does not understate the arrival", () => {
    const trips = planTrip(atlas(), timetable, from, to, NOW, new Set([0]));
    const transit = trips.find((t) => t.legs.some((leg) => leg.kind === "transit"));
    assert.ok(transit, "a transit itinerary should be offered");
    assert.equal(
      transit.arrive,
      CATCHABLE + RIDE,
      `arrival should be the 08:20 plus the ${RIDE} minute ride`,
    );
  });
});
