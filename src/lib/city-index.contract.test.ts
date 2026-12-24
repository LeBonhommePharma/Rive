import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Atlas, AtlasStop, Timetable } from "./atlas/types";
import { daysUntilService, departuresAtStop, networkOf } from "./schedule-testkit";
import { activeServiceIndexes, followingServiceIndexes } from "./services";
import { minutesOfDay } from "./time";

function shippedCities(): string[] {
  const index = JSON.parse(readFileSync(join(process.cwd(), "public", "data", "index.json"), "utf8")) as {
    cities?: Array<{ city?: unknown }>;
  };
  const cities = Array.isArray(index.cities)
    ? index.cities.map((row) => row.city).filter((city): city is string => typeof city === "string" && city.length > 0)
    : [];
  return cities;
}

const cityCache = new Map<string, { atlas: Atlas; timetable: Timetable }>();

function loadCity(city: string): { atlas: Atlas; timetable: Timetable } {
  const hit = cityCache.get(city);
  if (hit) return hit;
  const root = join(process.cwd(), "public", "data", city);
  const pack = {
    atlas: JSON.parse(readFileSync(join(root, "atlas.json"), "utf8")) as Atlas,
    timetable: JSON.parse(readFileSync(join(root, "timetable.json"), "utf8")) as Timetable,
  };
  cityCache.set(city, pack);
  return pack;
}

function stopIdsOnAtlas(atlas: Atlas): Set<string> {
  const stopIds = new Set(atlas.stops.map((stop) => stop.id));
  for (const stop of atlas.stops) {
    for (const child of stop.children ?? []) stopIds.add(child);
  }
  return stopIds;
}

function officialStopWithTimetable(
  atlas: Atlas,
  timetable: Timetable,
  active: Set<number>,
): AtlasStop | undefined {
  const withActive = atlas.stops.find((stop) => {
    if (stop.routes.length === 0) return false;
    const rows = timetable[stop.id];
    if (!Array.isArray(rows) || rows.length === 0) return false;
    return rows.some((row) => row.t.length > 0 && row.s.some((service) => active.has(service)));
  });
  if (withActive) return withActive;
  return atlas.stops.find((stop) => stop.routes.length > 0 && (timetable[stop.id]?.length ?? 0) > 0);
}

describe("city index contract", () => {
  const cities = shippedCities();

  it("lists at least one city in public/data/index.json", () => {
    assert.ok(cities.length > 0, "public/data/index.json cities[] is empty");
  });

  for (const city of cities) {
    describe(city, () => {
      it("timetable keys and route ids resolve on the atlas", () => {
        const { atlas, timetable } = loadCity(city);
        const stopIds = stopIdsOnAtlas(atlas);
        const routeIds = new Set(atlas.routes.map((route) => route.id));

        for (const stopId of Object.keys(timetable)) {
          assert.equal(stopIds.has(stopId), true, `${city} orphan timetable stop ${stopId}`);
        }
        for (const rows of Object.values(timetable)) {
          for (const row of rows) {
            assert.equal(routeIds.has(row.r), true, `${city} orphan timetable route ${row.r}`);
          }
        }
        for (const route of atlas.routes) {
          for (const dir of route.dirs) {
            if (!dir.line) continue;
            assert.equal(routeIds.has(route.id), true, `${city} drawn line without route ${route.id}`);
          }
        }
      });

      it("ships an atlas, trips and a summary of one build", () => {
        const [trips, meta] = ["trips.json", "meta.json"].map((name) => JSON.parse(readFileSync(join(process.cwd(), "public", "data", city, name), "utf8")));
        const { build } = loadCity(city).atlas.meta;
        assert.ok(build);
        assert.deepEqual([trips.build, meta.build], [build, build]);
      });

      it("has a line for every trip, and a place for every stop a trip calls at or a line is drawn through", () => {
        const { atlas, timetable } = loadCity(city);
        const net = networkOf(atlas, timetable);
        assert.deepEqual(net.stopIds.filter((id: string) => !net.stops.has(id)), []);
        assert.deepEqual(net.patterns.filter((pattern: { route?: unknown }) => !pattern.route), []);
        const drawn = [...net.routes.values()].flatMap((route) => route.dirs.flatMap((dir) => dir.stops));
        assert.deepEqual(drawn.filter((id) => !net.stops.has(id)), []);
      });

      it("runs a service on the days the agency's own calendars give it, and on no other", () => {
        const { atlas, timetable } = loadCity(city);
        const net = networkOf(atlas, timetable);
        const own = atlas.services.length;
        // An agency whose next file is in already hands over to it on its first day.
        const oneFile = net.services.length === own;
        const used = new Set(net.patterns.flatMap(({ packed }: { packed: { t: Array<[number[]]> } }) => packed.t.flatMap(([services]) => services)));
        for (let k = 0; k < Math.max(...net.services.map((days: string) => days.length)); k++) {
          const listed = activeServiceIndexes(atlas, new Date((net.firstDay + k) * 86_400_000 + 17 * 3_600_000));
          net.services.forEach((days: string, i: number) => {
            if (i >= own || !used.has(i)) return;
            const runs = days[k] === "1";
            if (runs !== listed.has(i)) assert.ok(!runs && !oneFile, `${city}: ${atlas.services[i]}, day ${k}`);
          });
        }
      });

      // Not "today": Sherbrooke and Trois-Rivières run nothing on 25 December
      // and 1 January, and say so in their own calendars.
      it("has an active service today or within three days", () => {
        const { atlas, timetable } = loadCity(city);
        assert.notEqual(
          daysUntilService(networkOf(atlas, timetable), new Date()),
          null,
          `${city} has no active service from ${new Date().toISOString()} on`,
        );
      });

      it("can list departures at a resolvable official stop", () => {
        const { atlas, timetable } = loadCity(city);
        const now = new Date();
        const active = activeServiceIndexes(atlas, now);
        const stop = officialStopWithTimetable(atlas, timetable, active);
        assert.ok(stop, `${city} has no official stop with routes and a timetable row`);
        const rows = timetable[stop.id];
        assert.ok(Array.isArray(rows) && rows.length > 0, `${city} ${stop.id} timetable row is empty`);

        const following = followingServiceIndexes(atlas, now);
        const at = minutesOfDay(now);
        const departures = departuresAtStop(atlas, timetable, stop, at, active, 32, undefined, following);
        assert.ok(Array.isArray(departures));
        const runs = (services: Set<number>, from: number) =>
          rows.some((row) => row.t.some((t) => t >= from) && row.s.some((service) => services.has(service)));
        if (runs(active, at)) {
          assert.ok(departures.length > 0, `${city} ${stop.name} should have a departure while services are active`);
        }
      });
    });
  }
});
