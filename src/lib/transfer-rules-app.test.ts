/**
 * The published page, not the server planner.
 *
 * `src/lib/planner.ts` serves /api/plan. The page riders actually load is
 * `public/Transit/app.js`, which carries its own `transferSearch`. Before this
 * test it connected with a hardcoded `arriveA + 2` in two places and read
 * `atlas.transfers` zero times, while loading an atlas that ships 745 transfer
 * rows for Québec and 361 for Sherbrooke.
 *
 * Measured on the committed data at ccbb91e, seed 20261223, 400 stop pairs per
 * city, before the fix:
 *   quebec      1517 itineraries,  46 connections with a declared minimum, 11 below it
 *   sherbrooke  2368 itineraries, 373 connections with a declared minimum,  9 below it
 * Worst case: the agency declares 3 minutes and the plan gave 2.
 *
 * Québec declares 252 pairs needing more than 2 minutes (72 at 3 min, 178 at
 * 5 min, 2 at 7 min) and no `transfer_type=3`. Sherbrooke declares 325 over
 * 2 minutes and 8 pairs as `transfer_type=3`, meaning not possible at all.
 *
 * This runs the real app.js planner, not a copy of its logic: the file is sliced
 * after its imports and evaluated in a VM, the way atlas-location.test.ts does.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";

const ROOT = new URL("../../public/Transit/", import.meta.url);
const CITIES = ["quebec", "sherbrooke"] as const;
const PAIRS = 400;
const SEED = 20261223;

type Leg = { kind: string; depart?: number; arrive?: number; from?: { lon: number; lat: number }; to?: { lon: number; lat: number } };
type Plan = { legs: Leg[] };
type Stop = { id: string; lon: number; lat: number };
type Atlas = { stops: Stop[]; services: unknown[]; transfers?: Array<{ from: string; to: string; type: number; sec?: number }> };

async function planner() {
  const src = readFileSync(new URL("app.js", ROOT), "utf8");
  const afterImports = src.indexOf("\n", src.indexOf('from "./bikes.js";')) + 1;
  const beforeDom = src.indexOf('window.addEventListener("pagehide", cancelLocation);');
  assert.ok(afterImports > 0 && beforeDom > afterImports, "app.js no longer has the expected import/DOM boundary");
  const slice = src.slice(afterImports, beforeDom).replaceAll("import.meta.url", JSON.stringify("https://rive.test/Transit/app.js"));

  const api: Record<string, unknown> = {};
  for (const m of ["webgpu", "celestial", "shade", "rive-kit", "buildings", "visibility", "conditions", "bikes"]) {
    Object.assign(api, await import(new URL(`${m}.js`, ROOT).href));
  }
  const noop = () => {};
  const context = vm.createContext({
    ...api, console, Math, Map, Set, JSON, Date, Number, String, Array, Object, Boolean, Promise, RegExp, Error,
    isFinite, isNaN, parseFloat, parseInt, encodeURIComponent, decodeURIComponent, structuredClone,
    URL, URLSearchParams, TextDecoder, AbortController, AbortSignal, Intl,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    requestAnimationFrame: () => 0,
    performance: { now: () => 0 },
    location: { search: "", href: "https://rive.test/Transit/" },
    fetch: async () => ({ ok: false, status: 503 }),
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    navigator: { language: "fr", userAgent: "node", geolocation: {} },
    window: { addEventListener: noop, matchMedia: () => ({ matches: false, addEventListener: noop }), devicePixelRatio: 1 },
    document: {
      getElementById: () => null,
      createElement: () => ({ style: {}, classList: { add: noop, remove: noop, toggle: noop }, addEventListener: noop }),
      addEventListener: noop,
      body: { classList: { add: noop, remove: noop } },
      documentElement: { style: { setProperty: noop } },
    },
  });
  vm.runInContext(slice, context, { filename: "app.js" });
  assert.equal(vm.runInContext("typeof planFromHere", context), "function", "app.js no longer defines planFromHere");
  return context;
}

/** Every connection the page offers between two transit legs, as whole minutes. */
function connections(city: string, context: vm.Context) {
  const atlas = JSON.parse(readFileSync(new URL(`../../public/data/${city}/atlas.json`, import.meta.url), "utf8")) as Atlas;
  const timetable = JSON.parse(readFileSync(new URL(`../../public/data/${city}/timetable.json`, import.meta.url), "utf8"));
  Object.assign(context, { __atlas: atlas, __timetable: timetable, __active: new Set(atlas.services.map((_, i) => i)) });
  vm.runInContext(`state.atlas = __atlas; state.timetable = __timetable; state.city = ${JSON.stringify(city)};`, context);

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
    let plans: Plan[];
    try {
      plans = JSON.parse(
        vm.runInContext("JSON.stringify(planFromHere({lon:__from.lon,lat:__from.lat,stopId:__from.id},__to,450,__active))", context),
      );
    } catch {
      continue;
    }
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
      const context = await planner();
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
