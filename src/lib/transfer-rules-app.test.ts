/**
 * The published page, not the server planner.
 *
 * Until December 2026 the page connected every two rides with a flat two
 * minutes and never read `atlas.transfers`, while loading an atlas that ships
 * 745 of those rows for Québec and 361 for Sherbrooke. Québec declares 252 pairs
 * that need more than 2 minutes (72 at 3 min, 178 at 5 min, 2 at 7 min).
 * Sherbrooke declares 325, and 8 pairs as `transfer_type=3`: not possible at all.
 *
 * This asks the page itself (app-page-testkit.ts), over a fixed sample of stop pairs.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";
import { appPage } from "./app-page-testkit";
import { clockAt } from "./schedule-testkit";

const CITIES = ["quebec", "sherbrooke"] as const;
const PAIRS = 400;
const SEED = 20261223;

type Leg = { kind: string; depart?: number; arrive?: number; from?: { lon: number; lat: number }; to?: { lon: number; lat: number } };
type Plan = { legs: Leg[] };
type Stop = { id: string; lon: number; lat: number };
type Atlas = { stops: Stop[]; services: unknown[]; transfers?: Array<{ from: string; to: string; type: number; sec?: number }> };

/** Every connection the page offers between two transit legs, as whole minutes. */
function connections(city: string, context: vm.Context) {
  const atlas = JSON.parse(readFileSync(new URL(`../../public/data/${city}/atlas.json`, import.meta.url), "utf8")) as Atlas;
  const trips = JSON.parse(readFileSync(new URL(`../../public/data/${city}/trips.json`, import.meta.url), "utf8"));
  // Every service at once, whatever its days, so that the sample reaches as many connections as there are.
  const clock = { ...clockAt(450, new Set(atlas.services.map((_, i) => i))), origin: 0 };
  Object.assign(context, { __atlas: atlas, __trips: trips, __clock: clock });
  vm.runInContext(`state.atlas = __atlas; state.net = openNetwork(__atlas, __trips); state.city = ${JSON.stringify(city)};`, context);

  const at = (lon: number, lat: number) => `${lon.toFixed(5)},${lat.toFixed(5)}`;
  const stopAt = new Map(atlas.stops.map((s) => [at(s.lon, s.lat), s.id]));
  const needs = new Map<string, number>();
  const impossible = new Set<string>();
  for (const row of atlas.transfers ?? []) {
    const pair = `${row.from}|${row.to}`;
    if (Number(row.type) === 3) impossible.add(pair);
    else if (Number.isFinite(Number(row.sec))) needs.set(pair, Number(row.sec) / 60);
  }

  let seed = SEED;
  const next = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const found: Array<{ pair: string; gap: number; needs?: number; impossible: boolean }> = [];
  let itineraries = 0;
  for (let i = 0; i < PAIRS; i += 1) {
    const from = atlas.stops[Math.floor(next() * atlas.stops.length)];
    const to = atlas.stops[Math.floor(next() * atlas.stops.length)];
    Object.assign(context, { __from: from, __to: to });
    const plans: Plan[] = JSON.parse(
      vm.runInContext("JSON.stringify(planFromHere({lon:__from.lon,lat:__from.lat,stopId:__from.id},__to,__clock))", context),
    );
    for (const plan of plans) {
      itineraries += 1;
      const rides = plan.legs.filter((l) => l.kind === "transit");
      for (let j = 0; j + 1 < rides.length; j += 1) {
        const alight = stopAt.get(at(rides[j].to!.lon, rides[j].to!.lat));
        const board = stopAt.get(at(rides[j + 1].from!.lon, rides[j + 1].from!.lat));
        if (!alight || !board) continue;
        const pair = `${alight}|${board}`;
        found.push({
          pair,
          gap: rides[j + 1].depart! - rides[j].arrive!,
          needs: needs.get(pair),
          impossible: impossible.has(pair),
        });
      }
    }
  }
  return { itineraries, found, declared: needs.size, impossibleCount: impossible.size };
}

describe("the published page honours the agency's transfer rules", () => {
  for (const city of CITIES) {
    it(`${city}: no connection is shorter than transfers.txt allows`, async () => {
      const context = await appPage();
      const { itineraries, found, declared, impossibleCount } = connections(city, context);

      // Anti-vacuity. A pass here must mean the rules were consulted on real
      // connections, not that the sample produced none to consult.
      assert.ok(itineraries > 100, `only ${itineraries} itineraries for ${city}; the sample stopped exercising the planner`);
      assert.ok(declared > 0, `${city} atlas ships no declared transfer minimums, so this test proves nothing`);
      const governed = found.filter((c) => c.needs !== undefined);
      assert.ok(governed.length > 0, `none of ${found.length} connections in ${city} had a declared minimum; sample no longer reaches them`);

      const short = governed.filter((c) => c.gap < c.needs!);
      assert.deepEqual(
        short.map((c) => `${c.pair} needs ${c.needs} min, offered ${c.gap}`),
        [],
        `${short.length} of ${governed.length} connections in ${city} are shorter than the agency declares`,
      );

      const banned = found.filter((c) => c.impossible);
      assert.deepEqual(
        banned.map((c) => c.pair),
        [],
        `${city} declares ${impossibleCount} pairs as transfer_type=3; the page offered ${banned.length} of them`,
      );
    });
  }
});
