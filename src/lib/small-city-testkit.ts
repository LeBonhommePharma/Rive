/** The page riders load, opened on a city of two stops, at a time and on a network that the test decides. */
import vm from "node:vm";
import { dayNumber, instantOf } from "../../public/Transit/schedule.js";
import { encodePolyline } from "../../scripts/ingest-gtfs.mjs";
import { appPage, pageDocument, sketch } from "./app-page-testkit";

export const DAY = "20260915";
const minutes = (clock: string) => Number(clock.split(":")[0]) * 60 + Number(clock.split(":")[1]);
export const instant = (clock: string, day = DAY) => instantOf(dayNumber(day), minutes(clock));

/** Buses of line 1 from Départ to Arrivée, twenty minutes away, every day of September. */
export function files(city: string, build: string, departures: string[], { end = "20260930", from = "Départ" } = {}) {
  const atlas = {
    meta: {
      city, build, center: [-71.2, 46.8], zoom: 12, start: "20260901", end, attribution: "Données de test",
      agencies: [{ id: "T", name: "Test", url: "https://agency.test/avis", start: "20260901", end }],
    },
    services: ["daily"], calendar: [], exceptions: [], transfers: [],
    routes: [{ id: `${city}-1`, shortName: "1", longName: "Un", type: 3, color: "#123456", textColor: "#FFFFFF", agencyId: "T", dirs: [{ id: 0, headsign: "Arrivée", line: encodePolyline([[-71.2, 46.8], [-71.1, 46.8]]), stops: ["A", "B"], hops: [20] }] }],
    stops: [
      { id: "A", name: from, lon: -71.2, lat: 46.8, kind: 0, agencyId: "T", routes: [`${city}-1`] },
      { id: "B", name: "Arrivée", lon: -71.1, lat: 46.8, kind: 0, agencyId: "T", routes: [`${city}-1`] },
    ],
  };
  const trips = {
    v: 1, build, from: "20260901", services: [["daily", "1".repeat(Number(end.slice(6)))]], agencies: [{ id: "T", start: "20260901", end }],
    stops: ["A", "B"], patterns: [{ r: `${city}-1`, d: 0, h: "Arrivée", s: [0, 1], k: ["0k"], t: [[[0], departures.map(minutes), 0]] }],
  };
  return { atlas, trips };
}

export type Files = ReturnType<typeof files>;

/** The page with `network` behind it: what each city's files hold now, or an error, or a wait for either. Requests are counted. */
export async function open(network: Record<string, Files | Error | Promise<Files>>, clock: string, day = DAY, query = "?city=quebec") {
  const time = { now: instant(clock, day) };
  class PageDate extends Date {
    constructor(...args: [] | [number | string]) {
      if (args.length > 0) super(args[0]!);
      else super(time.now);
    }
    static now() {
      return time.now;
    }
  }
  const document = pageDocument(["board", "due", "trips"]);
  const map = sketch();
  document.box("stage").getContext = () => map.canvas;
  const asked: string[] = [];
  const context = await appPage({
    document,
    location: { search: query, href: `https://rive.test/Transit/${query}` },
    Date: PageDate,
    fetch: async (url: URL | string) => {
      const [, city, name] = String(url).match(/\/data\/([^/]+)\/(\w+)\.json/) ?? [];
      if (String(url).endsWith("/data/index.json")) return new Response(JSON.stringify({ cities: Object.keys(network).map((id) => ({ city: id, name: id })) }));
      if (name === "atlas" || name === "trips" || name === "meta") asked.push(`${city}/${name}${name !== "meta" && String(url).includes("?") ? " afresh" : ""}`);
      const here = await network[city];
      if (here instanceof Error) throw here;
      const body = name === "meta" ? here?.atlas.meta : name === "atlas" ? here?.atlas : name === "trips" ? here?.trips : undefined;
      return body ? new Response(JSON.stringify(body)) : new Response("", { status: 404 });
    },
  });
  const run = (code: string, args: Record<string, unknown> = {}) => vm.runInContext(`(({ ${Object.keys(args)} }) => (${code}))(__args)`, Object.assign(context, { __args: args }));
  run("hour12Cache = false"); // whatever this machine is set to
  return {
    run, asked,
    see: (id: string) => document.box(id).text,
    box: document.box,
    document,
    /** What the map shows now. */
    drawn: () => {
      map.marks.length = 0;
      run("draw()");
      return [...map.marks];
    },
    /** When all that was on its way has arrived. */
    settled: () => new Promise((done) => setTimeout(done, 5)),
    load: (city: string) => run("loadCity(city)", { city }) as Promise<boolean>,
    at(next: string, on = day) {
      time.now = instant(next, on);
      run("followClock()");
    },
    type(value: string) {
      document.box("at").value = value;
      document.box("at").fire("change");
    },
  };
}
