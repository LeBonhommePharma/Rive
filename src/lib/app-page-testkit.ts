/**
 * The published page's own functions, for tests.
 *
 * Riders load `public/Transit/app.js`, not the Next app. This runs the real file
 * rather than a copy of it: sliced after its imports, stopped before it touches
 * the page, and evaluated in a VM with inert browser globals.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ROOT = new URL("../../public/Transit/", import.meta.url);

type Listener = (event: Record<string, unknown>) => void;

/** A canvas nobody looks at: every call is accepted, and text has a width. */
const paper: unknown = new Proxy(() => paper, {
  get: (_, name) => (name === Symbol.toPrimitive ? () => 0 : name === "width" ? 10 : name === "data" ? new Uint8ClampedArray(4) : paper),
  set: () => true,
  apply: () => paper,
});

export type Mark = { what: string; x: number; y: number; alpha: number };

/** A canvas that remembers its dots and its words, where they are and how faint. */
export function sketch() {
  const pen: Record<string | symbol, unknown> = { globalAlpha: 1 };
  const marks: Mark[] = [];
  const mark = (what: string, x: number, y: number) => marks.push({ what, x, y, alpha: Number(pen.globalAlpha) });
  const canvas = new Proxy(pen, {
    get: (_, name) =>
      name === "arc" ? (x: number, y: number) => mark("dot", x, y)
        : name === "fillText" ? mark
          : name in pen ? pen[name] : (paper as Record<string | symbol, unknown>)[name],
    set: (_, name, value) => ((pen[name] = value), true),
  });
  return { canvas, marks };
}

/** One element of the page: enough of it to be written to, pressed and read back. */
class Box {
  innerHTML = "";
  textContent = "";
  value = "";
  title = "";
  hidden = false;
  tagName = "DIV";
  [size: string]: unknown;
  style: Record<string, unknown> = { setProperty() {} };
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  listeners = new Map<string, Listener[]>();
  classes = new Set<string>();
  classList = {
    add: (...names: string[]) => names.forEach((name) => this.classes.add(name)),
    remove: (...names: string[]) => names.forEach((name) => this.classes.delete(name)),
    contains: (name: string) => this.classes.has(name),
    toggle: (name: string, on = !this.classes.has(name)) => (on ? this.classes.add(name) : this.classes.delete(name)),
  };
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener() {}
  /** What happens on the page when the rider does this. */
  fire(type: string, event: Record<string, unknown> = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener({ target: this, preventDefault() {}, stopPropagation() {}, ...event });
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  contains(other: unknown) {
    return other === this;
  }
  closest() {
    return null;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  appendChild() {}
  replaceChildren() {}
  remove() {}
  focus() {}
  scrollTo() {}
  scrollIntoView() {}
  setPointerCapture() {}
  getContext() {
    return paper;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844, x: 0, y: 0 };
  }
  /** What a reader sees, without the markup. */
  get text() {
    return (this.innerHTML || this.textContent).replace(/<[^>]*>/g, " ").replaceAll("&#39;", "'").replaceAll("&amp;", "&").replace(/\s+/g, " ").trim();
  }
}

/** A document whose elements come into being when they are asked for. Those named in `closed` start out hidden. */
export function pageDocument(closed: string[] = []) {
  const boxes = new Map<string, Box>();
  const box = (id: string): Box => {
    if (!boxes.has(id)) boxes.set(id, Object.assign(new Box(), { hidden: closed.includes(id) }));
    return boxes.get(id)!;
  };
  return Object.assign(new Box(), {
    box,
    activeElement: null as Box | null,
    getElementById: box,
    createElement: () => new Box(),
    body: new Box(),
    documentElement: new Box(),
  });
}

/**
 * `globals` replace the inert ones: a document, a clock, a network. Given a
 * document, the whole page runs: it wires itself up and loads its first city.
 */
export async function appPage(globals: Record<string, unknown> = {}): Promise<vm.Context> {
  const src = readFileSync(new URL("app.js", ROOT), "utf8");
  const afterImports = src.indexOf("\n", src.indexOf('from "./bikes.js";')) + 1;
  const beforeDom = src.indexOf('window.addEventListener("pagehide", cancelLocation);');
  assert.ok(afterImports > 0 && beforeDom > afterImports, "app.js no longer has the expected import/DOM boundary");
  const slice = src.slice(afterImports, globals.document ? undefined : beforeDom).replaceAll("import.meta.url", JSON.stringify("https://rive.test/Transit/app.js"));

  const api: Record<string, unknown> = {};
  for (const m of ["webgpu", "celestial", "shade", "rive-kit", "buildings", "visibility", "schedule", "conditions", "bikes"]) {
    Object.assign(api, await import(new URL(`${m}.js`, ROOT).href));
  }
  const noop = () => {};
  const context = vm.createContext({
    ...api, console, Math, Map, Set, JSON, Date, Number, String, Array, Object, Boolean, Promise, RegExp, Error,
    isFinite, isNaN, parseFloat, parseInt, encodeURIComponent, decodeURIComponent, structuredClone,
    URL, URLSearchParams, TextDecoder, AbortController, AbortSignal, Intl,
    clearTimeout, queueMicrotask,
    // A page is never finished. The test process is.
    setTimeout: (run: () => void, ms: number) => setTimeout(run, ms).unref(),
    setInterval: () => 0, clearInterval() {},
    devicePixelRatio: 1, innerWidth: 390, innerHeight: 844,
    matchMedia: () => ({ matches: false, addEventListener: noop }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    history: { replaceState: noop },
    requestAnimationFrame: () => 0,
    performance: { now: () => 0 },
    location: { search: "", href: "https://rive.test/Transit/" },
    fetch: async () => ({ ok: false, status: 503 }),
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    navigator: { language: "fr", userAgent: "node", geolocation: {} },
    window: { addEventListener: noop, matchMedia: () => ({ matches: false, addEventListener: noop }), devicePixelRatio: 1, innerWidth: 390, innerHeight: 844 },
    document: {
      getElementById: () => null,
      createElement: () => ({ style: {}, classList: { add: noop, remove: noop, toggle: noop }, addEventListener: noop }),
      addEventListener: noop,
      body: { classList: { add: noop, remove: noop } },
      documentElement: { style: { setProperty: noop } },
    },
    ...globals,
  });
  vm.runInContext(slice, context, { filename: "app.js" });
  assert.equal(vm.runInContext("typeof planFromHere", context), "function", "app.js no longer defines planFromHere");
  return context;
}
