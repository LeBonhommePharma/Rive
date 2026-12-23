/**
 * What the page riders load does with a detour, a live feed, a slow network and
 * a stop without a rider at it. It runs the published file, start to finish.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as pageBikes from "../../public/Transit/bikes.js";
import * as pageKit from "../../public/Transit/rive-kit.js";
import * as pageVisibility from "../../public/Transit/visibility.js";
import { encodePolyline } from "../../scripts/ingest-gtfs.mjs";
import * as bikeshare from "./bikeshare";
import { files, open } from "./small-city-testkit";
import { parseClock24 } from "./time";
import * as visibility from "./visibility";
import { remainMinutes } from "./watch-remain";

const quebec = () => files("quebec", "a", ["08:10", "08:30", "09:00"]);

async function atDepart(network = { quebec: quebec() }) {
  const page = await open(network, "08:00");
  await page.load("quebec");
  page.run("openStop(findStop('A'))");
  return page;
}

describe("the page", () => {
  it("draws itself, by day and by night, near and far, with a line and a trip on it", async () => {
    const page = await atDepart();
    page.run("(state.routeId = 'quebec-1', state.dest = findStop('B'), openPlan(state.dest))");
    for (const theme of ["day", "night"]) {
      for (const zoom of [9, 12, 15, 18]) {
        for (const pitch of [0, 50]) {
          page.run("(state.theme = theme, state.camera.zoom = zoom, state.camera.pitch = pitch, draw())", { theme, zoom, pitch });
        }
      }
    }
    page.run("(renderNearby(), renderLines(), renderDue(), renderBikes(), paintMapHud())");
    assert.match(page.see("due"), /Prochains À 08:00, près de l’arrêt Départ\. .*Arrivée Départ · 0 m · 08:10 08:30 09:00/);
  });

  it("speaks English to the end", async () => {
    const page = await atDepart();
    page.run("(state.locale = 'en', state.routeId = 'quebec-1', openStop(state.stop), renderDue())");
    page.run("(state.detours = [{ routeId: 'quebec-1', skipStopIds: ['A'] }], openStop(state.stop))");
    const seen = `${page.see("board")} ${page.see("due")}`;
    assert.match(seen, /Detour under way/);
    assert.doesNotMatch(seen, /[éèàê]t|Passages|Horaires|demain|Arrêt/);
  });
});

describe("where a trip starts", () => {
  it("is where the rider is, else the stop they opened, and never the middle of the map", async () => {
    const page = await atDepart();
    page.run("state.here = { lon: -71.25, lat: 46.85, source: 'map' }");
    assert.equal(page.run("riderPoint().stopId"), "A");
    assert.match(page.run("originDescription()"), /l’arrêt Départ/);
    page.run("state.here = { lon: -71.21, lat: 46.8, source: 'manual' }");
    assert.equal(page.run("riderPoint().lon"), -71.21);
    assert.match(page.run("originDescription()"), /ton départ choisi/);
  });
});

describe("a line that is offered", () => {
  it("has its departures shown, however far its stop is", async () => {
    const page = await atDepart();
    page.run("(state.stop = null, state.here = { lon: -71.2, lat: 46.8099, source: 'manual' }, renderLines())");
    assert.match(page.see("lines"), /1/, "1100 m away");
    page.run("(state.routeId = 'quebec-1', renderDue())");
    assert.match(page.see("due"), /Départ · 1[.,]1 km · 08:10/);
  });
});

describe("a detour", () => {
  it("closes its stops to its own line, while it lasts", async () => {
    const page = await atDepart();
    const put = (detour: object) => {
      page.run("(state.detours = [detour], openStop(state.stop))", { detour: { routeId: "quebec-1", skipStopIds: ["A"], ...detour } });
      return page.see("board");
    };
    assert.match(put({}), /Détour en cours.*Arrêt temporairement non desservi : Départ.*Aucun passage/);
    assert.match(put({ routeId: "another" }), /Arrivée 08:10/);
    assert.match(put({ until: page.run("Date.now()") - 1 }), /Arrivée 08:10/, "it is over");
  });

  it("redraws the ride, and only as long as it lasts", async () => {
    const page = await atDepart();
    const round = [[-71.2, 46.8], [-71.15, 46.85], [-71.1, 46.8]];
    const drawn = (until: number) => {
      page.run("(state.detours = [{ routeId: 'quebec-1', shape, until }], state.dest = findStop('B'), openPlan(state.dest))", { shape: encodePolyline(round), until });
      return JSON.parse(page.run("JSON.stringify(state.trips.flatMap((trip) => trip.legs).find((leg) => leg.kind === 'transit').line)"));
    };
    assert.deepEqual(drawn(page.run("Date.now()") + 60_000), round);
    assert.deepEqual(drawn(page.run("Date.now()") - 1), [round[0], round[2]]);
  });
});

describe("live updates", () => {
  it("take nothing off a line for one trip that does not run, or passes one stop by", async () => {
    const page = await atDepart();
    const read = (trip_update: object) => page.run("JSON.stringify(parseRealtimePayload({ entity: [{ trip_update }] }))", { trip_update });
    const one = { trip_id: "42", route_id: "quebec-1" };
    const nothing = { updates: [], vehicles: [], shapes: {}, detours: [] };
    assert.deepEqual(JSON.parse(read({ trip: { ...one, schedule_relationship: 3 } })), nothing);
    assert.deepEqual(JSON.parse(read({ trip: { ...one, schedule_relationship: 3 }, stop_time_update: [{ stop_id: "A" }] })), nothing);
    assert.deepEqual(JSON.parse(read({ trip: one, stop_time_update: [{ stop_id: "A", schedule_relationship: 1 }] })), nothing);
    const line = JSON.parse(read({ trip: { route_id: "quebec-1" }, stop_time_update: [{ stop_id: "A", schedule_relationship: 1 }] }));
    assert.deepEqual(line.detours, [{ routeId: "quebec-1", skipStopIds: ["A"] }], "a whole line that passes a stop by is a detour");
  });

  it("of a city the rider has left are dropped", async () => {
    const page = await open({ quebec: quebec(), montreal: files("montreal", "m", ["08:20"]) }, "08:00");
    await page.load("montreal");
    page.run("state.bikes = [{ id: 'montreal' }]");
    const late = page.run("(state.city = 'quebec', loadBikes())") as Promise<void>;
    page.run("state.city = 'montreal'");
    await late;
    assert.deepEqual(page.run("state.bikes.map((bike) => bike.id).join()"), "montreal");
  });
});

describe("a slow network", () => {
  const reply = (pieces: number, wait: number) =>
    new Response(
      new ReadableStream({
        async start(stream) {
          for (let i = 0; i < pieces; i++) {
            await new Promise((done) => setTimeout(done, wait));
            stream.enqueue(new TextEncoder().encode(i === 0 ? "[1" : i === pieces - 1 ? "]" : ",1"));
          }
          stream.close();
        },
      }),
    );

  it("is waited for as long as it says something", async () => {
    const page = await atDepart();
    // Twenty seconds in the page; here, forty thousandths of one.
    page.run("(setTimeoutWas = setTimeout, setTimeout = (run, ms) => setTimeoutWas(run, ms / 500))");
    page.run("fetch = async () => reply()", { reply: () => reply(8, 20) });
    assert.equal((await page.run("fetchJsonLimited('https://rive.test/x')")).length, 7, "160 ms in all, never 40 without a word");
  });

  it("is given up on when it says nothing", async () => {
    const page = await atDepart();
    page.run("(setTimeoutWas = setTimeout, setTimeout = (run, ms) => setTimeoutWas(run, ms / 500))");
    page.run("fetch = (_, { signal }) => new Promise((_, fail) => signal.addEventListener('abort', () => fail(new Error('silence'))))");
    const alive = setTimeout(() => {}, 5000);
    await assert.rejects(page.run("fetchJsonLimited('https://rive.test/x')"), /silence/);
    clearTimeout(alive);
  });
});

describe("the public map servers", () => {
  const asker = async (reply: () => Promise<Response>) => {
    const page = await atDepart();
    const sent = { count: 0 };
    page.run("(fetch = (...of) => { sent.count += 1; return reply(...of); }, asker = overpassAsker(1000, (raw) => raw.elements))", { sent, reply });
    return { page, sent, ask: (key: string) => page.run("asker.ask(key, 'query')", { key }) as Promise<unknown> };
  };

  it("are asked a question once", async () => {
    const { ask, sent } = await asker(async () => new Response('{"elements":[]}'));
    assert.equal(String(await ask("here")), "", "nothing there is an answer too");
    assert.equal(await ask("here"), null);
    assert.notEqual(await ask("there"), null);
    assert.equal(sent.count, 2);
  });

  it("are left alone for a minute after they refuse", async () => {
    let status = 429;
    const { page, ask, sent } = await asker(async () => new Response('{"elements":[],"remark":"runtime error: timed out"}', { status }));
    assert.equal(await ask("here"), null);
    assert.equal(await ask("there"), null);
    assert.equal(sent.count, 2, "each of the two servers once");
    page.at("08:02");
    status = 200;
    sent.count = 0;
    assert.equal(await ask("here"), null, "out of time is no answer");
    assert.equal(sent.count, 2);
  });
});

describe("one answer from the page and from the server", () => {
  it("to a time typed by hand", () => {
    const typed: Array<[string, number | null]> = [
      ["16:00", 960], ["1600", 960], ["16 h 05", 965], ["16h", 960], ["7", 420], ["7h30", 450], ["730", 450], ["4:05 PM", 965], ["4 p.m.", 960],
      ["12 am", 0], ["12:30 pm", 750], ["24:00", null], ["16:60", null], ["13 pm", null], ["0 am", null], ["midi", null], ["", null], ["16:5", null],
    ];
    for (const [text, want] of typed) assert.deepEqual([pageKit.parseClock24(text), parseClock24(text)], [want, want], `"${text}"`);
  });

  it("to how far one can see", () => {
    for (const weather of [{ visibility: 50 }, { visibility: 0 }, { visibilityKm: 5 }, { visibility_m: 900 }, { visibility: 24140 }, {}, null, { visibility: -1 }]) {
      assert.equal(pageVisibility.visibilityMetersFromWeather(weather), visibility.visibilityMetersFromWeather(weather), JSON.stringify(weather));
    }
    assert.equal(pageVisibility.visibilityMetersFromWeather({ visibility: 50 }), visibility.MIN_VISIBILITY_M, "50 m of fog is not 50 km of clear air");
  });

  it("to when the next bus leaves", () => {
    const now = new Date(Date.UTC(2026, 8, 15, 12, 0, 30));
    const minute = Date.UTC(2026, 8, 15, 12, 0);
    for (const departs of [[minute], [minute - 60_000], [minute - 60_000, minute + 600_000], [], null, ["soon"]]) {
      assert.equal(pageKit.remainMinutes(departs, now), remainMinutes(departs, now), JSON.stringify(departs));
    }
    assert.equal(pageKit.remainMinutes([minute], now), 0);
  });

  it("to which bikes there are, from either version of the feed", () => {
    const station = (id: string, name: unknown) => ({ station_id: id, name, lon: -71.2, lat: 46.8 });
    const info = { data: { stations: [station("1", "Parc"), station("2", [{ text: "Park", language: "en" }, { text: "Parc", language: "fr-CA" }]), station("3", "Fermée")] } };
    const status = {
      data: {
        stations: [
          { station_id: "1", num_bikes_available: 4, num_docks_available: 2, is_installed: 1, is_renting: 1, is_returning: 1 },
          { station_id: "2", num_vehicles_available: 3, num_docks_available: 5, is_installed: true, is_renting: true, is_returning: true },
          { station_id: "3", num_bikes_available: 6, num_docks_available: 6, is_installed: false },
        ],
      },
    };
    const found = pageBikes.mergeStations(info, status, "avelo");
    assert.deepEqual(found, bikeshare.mergeStations(info, status, "avelo"));
    assert.deepEqual(found.map((bike: { name: string; bikes: number }) => [bike.name, bike.bikes]), [["Parc", 4], ["Parc", 3]], "and none at the closed one");
  });
});
