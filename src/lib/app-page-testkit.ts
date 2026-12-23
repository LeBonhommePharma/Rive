/**
 * The published page's own functions, for tests.
 *
 * Riders load `public/Transit/app.js`, not the server planner, and the two carry
 * separate copies of the timetable logic. This runs the real file rather than a
 * copy of it: sliced after its imports, stopped before it touches the page, and
 * evaluated in a VM with inert browser globals.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ROOT = new URL("../../public/Transit/", import.meta.url);

export async function appPage(): Promise<vm.Context> {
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
