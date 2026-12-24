/**
 * The page riders load, over time: a board left open, a time typed in, a city
 * that does not come, a schedule replaced while somebody is looking at it.
 *
 * It runs the published file itself, on a small city, with a clock that the tests
 * move by hand (small-city-testkit.ts).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";
import { remainMinutes, watchPulseFromPayload } from "../../public/Transit/rive-kit.js";
import { pageDocument } from "./app-page-testkit";
import { DAY, files, instant, open, type Files } from "./small-city-testkit";

const HOURLY = Array.from({ length: 14 }, (_, i) => `${String(i + 7).padStart(2, "0")}:00`);

describe("a page left open", () => {
  it("moves its board and its clock on by itself", async () => {
    const page = await open({ quebec: files("quebec", "a", HOURLY) }, "08:59");
    await page.load("quebec");
    page.run("openStop(findStop('A'))");
    assert.match(page.see("board"), /Passages à 08:59\..* 09:00 10:00/);
    page.at("09:00");
    assert.match(page.see("board"), /Passages à 09:00\..* 09:00 10:00/, "the bus is here for the whole of its minute");
    page.at("09:01");
    assert.match(page.see("board"), /Passages à 09:01\..*Arrivée 10:00/);
    assert.equal(page.box("at").value, "09:01");
  });

  it("goes on into the next day", async () => {
    const page = await open({ quebec: files("quebec", "a", HOURLY) }, "19:59");
    await page.load("quebec");
    page.run("openStop(findStop('A'))");
    page.at("20:01");
    assert.match(page.see("board"), /Arrivée demain 07:00/);
    page.at("06:30", "20260916");
    assert.match(page.see("board"), /Passages à 06:30\..*Arrivée 07:00 08:00/);
    assert.doesNotMatch(page.see("board"), /demain/);
  });

  it("leaves alone the time somebody is typing", async () => {
    const page = await open({ quebec: files("quebec", "a", HOURLY) }, "08:00");
    await page.load("quebec");
    page.at("08:01");
    page.document.activeElement = page.box("at");
    page.box("at").value = "1";
    page.at("08:02");
    assert.equal(page.box("at").value, "1");
  });

  it("replans the trip, and keeps the one that was picked", async () => {
    const page = await open({ quebec: files("quebec", "a", ["08:10", "08:30", "09:00"]) }, "08:00");
    await page.load("quebec");
    page.run("(state.stop = findStop('A'), state.dest = findStop('B'), openPlan(state.dest))");
    const ride = () => page.run("state.trips.flatMap((trip) => trip.legs).find((leg) => leg.kind === 'transit')?.clocks.join(' ')");
    assert.equal(ride(), "08:10 08:30");
    page.run("state.trips.findIndex((trip) => trip.id === 'road') >= 0 && (state.tripIndex = state.trips.findIndex((trip) => trip.id === 'road'))");
    page.at("08:11");
    assert.equal(ride(), "08:30 08:50");
    assert.equal(page.run("currentTrip().id"), "road");
  });
});

describe("a time typed in", () => {
  const start = async (clock: string) => {
    const page = await open({ quebec: files("quebec", "a", HOURLY) }, clock);
    await page.load("quebec");
    page.run("openStop(findStop('A'))");
    return page;
  };

  it("is the next time a clock shows it", async () => {
    const page = await start("10:30");
    page.type("14h30");
    assert.match(page.see("board"), /Passages à 14:30\..*Arrivée 15:00 16:00/);
    page.type("7:30");
    assert.match(page.see("board"), /Passages demain à 07:30\..*Arrivée 08:00 09:00/, "this morning's 7:30 is gone");
  });

  it("tells the day after tomorrow from tomorrow", async () => {
    const page = await start("22:00");
    page.type("21:00");
    assert.match(page.see("board"), /Passages demain à 21:00\..*Arrivée après-demain 07:00/);
  });

  it("moves the board and the trip together, and both say it is tomorrow", async () => {
    const page = await start("10:30");
    page.run("(state.dest = findStop('B'), openPlan(state.dest))");
    assert.match(page.see("trips"), /Départ depuis l’arrêt Départ\./, "now needs no saying");
    page.type("08:30");
    assert.match(page.see("board"), /Passages demain à 08:30\..*Arrivée 09:00 10:00/);
    assert.match(page.see("trips"), /Départ demain à 08:30 depuis l’arrêt Départ\..*09:00/);
    page.type("23:00");
    assert.match(page.see("board"), /Passages à 23:00\..*Arrivée demain 07:00/);
  });

  it("stays put until it comes, then the page follows the clock again", async () => {
    const page = await start("10:30");
    page.type("14:30");
    page.at("12:00");
    assert.match(page.see("board"), /Passages à 14:30/);
    assert.equal(page.box("at").value, "14:30");
    page.at("14:31");
    assert.match(page.see("board"), /Passages à 14:31/);
  });

  it("is given up with an empty field, and nonsense changes nothing", async () => {
    const page = await start("10:30");
    page.type("14:30");
    page.type("bientôt");
    assert.equal(page.box("at").value, "14:30");
    page.type("");
    assert.equal(page.box("at").value, "10:30");
    assert.equal(page.run("state.at"), null);
  });
});

describe("cities that come and go", () => {
  const two = () => ({ quebec: files("quebec", "a", HOURLY), montreal: files("montreal", "m", HOURLY, { from: "Berri" }) });

  it("asks for both files afresh when a cache holds one of an older pair", async () => {
    const { atlas } = files("sherbrooke", "new", HOURLY);
    const { trips } = files("sherbrooke", "old", HOURLY);
    const network: Record<string, Files> = { ...two(), sherbrooke: { atlas, trips } };
    const page = await open(network, "08:00");
    await page.load("quebec");
    page.asked.length = 0;
    await assert.rejects(page.load("sherbrooke"), /two different builds/);
    assert.deepEqual(page.asked, ["sherbrooke/atlas", "sherbrooke/trips", "sherbrooke/atlas afresh", "sherbrooke/trips afresh"]);
    assert.equal(page.run("state.city"), "quebec", "half a city is no city");
    network.sherbrooke = files("sherbrooke", "new", HOURLY);
    assert.equal(await page.load("sherbrooke"), true);
  });

  it("does not report the failure of a city the rider has left", async () => {
    const page = await open({ ...two(), sherbrooke: new Error("réseau") }, "08:00");
    const failing = page.load("sherbrooke");
    const wanted = page.load("montreal");
    assert.equal(await failing, false);
    assert.equal(await wanted, true);
    assert.equal(page.run("state.city"), "montreal");
  });

  it("lets go of the stop, the line and the trip on the way to another city, and of nothing on a reload", async () => {
    const network: Record<string, Files> = two();
    const page = await open(network, "08:00");
    await page.load("quebec");
    page.run("openStop(findStop('A'))");
    page.run("(state.routeId = 'quebec-1', state.dest = findStop('B'), openPlan(state.dest))");
    network.quebec = files("quebec", "b", ["08:05"], { from: "Départ, quai 2" });
    await page.run("refreshFeeds(false)");
    assert.match(page.see("board"), /Départ, quai 2 .*Arrivée 08:05/, "the new file, on the same open board");
    assert.deepEqual([page.run("state.stop.id"), page.run("state.dest.id"), page.run("state.routeId")], ["A", "B", "quebec-1"]);
    await page.load("montreal");
    assert.deepEqual([page.run("state.stop"), page.run("state.dest"), page.run("state.routeId")], [null, null, null]);
    assert.deepEqual(["board", "trips", "due"].map((id) => page.box(id).hidden), [true, true, true]);
  });

  it("knows the line and the stop again under next season's numbers", async () => {
    const network: Record<string, Files> = two();
    const page = await open(network, "08:00");
    const season = (build: string, tag: string) => {
      const next = files("quebec", build, HOURLY);
      const renamed = JSON.stringify(next).replaceAll('"A"', `"${tag}A"`).replaceAll('"B"', `"${tag}B"`).replaceAll("quebec-1", `${tag}quebec-1`);
      const parsed = JSON.parse(renamed) as Files;
      parsed.atlas.stops.forEach((stop, i) => Object.assign(stop, { code: String(100 + i) }));
      return parsed;
    };
    network.quebec = season("autumn", "");
    await page.load("quebec");
    network.quebec = season("autumn, again", "");
    await page.run("refreshFeeds(false)");
    page.run("openStop(findStop('A'))");
    page.run("(state.routeId = 'quebec-1', state.dest = findStop('B'), openPlan(state.dest))");
    network.quebec = season("winter", "w:");
    await page.run("refreshFeeds(false)");
    assert.deepEqual([page.run("state.stop.id"), page.run("state.dest.id"), page.run("state.routeId")], ["w:A", "w:B", "w:quebec-1"]);
    assert.match(page.see("board"), /Départ .*Arrivée 08:00/);
    assert.match(page.see("trips"), /depuis l’arrêt Départ/);
  });

  it("closes a trip whose first stop is gone, rather than start it somewhere else", async () => {
    const network: Record<string, Files> = two();
    const page = await open(network, "08:00");
    await page.load("quebec");
    page.run("openStop(findStop('A'))");
    page.run("(state.dest = findStop('B'), openPlan(state.dest))");
    const moved = files("quebec", "b", HOURLY);
    network.quebec = JSON.parse(JSON.stringify(moved).replaceAll('"A"', '"elsewhere"')) as Files;
    await page.run("refreshFeeds(false)");
    assert.deepEqual(["board", "trips"].map((id) => page.box(id).hidden), [true, true]);
    assert.equal(page.run("state.dest"), null);
  });

  it("asks again for the city that failed, when the rider asks", async () => {
    const network: Record<string, Files | Error> = { ...two(), montreal: new Error("réseau") };
    const page = await open(network, "08:00");
    await page.load("quebec");
    await assert.rejects(page.load("montreal"), /réseau/);
    assert.equal(page.run("state.city"), "quebec");
    network.montreal = two().montreal;
    await page.run("refreshFeeds(false)");
    assert.equal(page.run("state.city"), "quebec", "nobody is moved to another city by a timer");
    await page.run("loadCity('montreal').then(() => refreshFeeds(true))");
    assert.equal(page.run("state.city"), "montreal");
    assert.ok(page.box("refresh").classes.has("ok"));
  });

  it("opens the stop of a link, whichever city it is in, and downloads that city once", async () => {
    const page = await open(two(), "08:00", DAY, "?city=montreal&stop=A");
    await page.load("montreal");
    await page.settled();
    assert.match(page.see("board"), /Berri .*Arrivée 08:00/);
    assert.equal(page.run("state.stop.id"), "A");
    assert.deepEqual(page.asked, ["montreal/atlas", "montreal/trips"]);
  });

  it("leaves the stop of a link closed when the rider has opened another meanwhile", async () => {
    let arrive!: (montreal: Files) => void;
    const page = await open({ montreal: new Promise((done) => (arrive = done)) }, "08:00", DAY, "?city=montreal&stop=A");
    const load = page.load("montreal").then(() => page.run("openStop(findStop('B'))"));
    arrive(two().montreal);
    await load;
    await page.settled();
    assert.equal(page.run("state.stop.id"), "B");
  });

  it("downloads a city once, however many places the phone reports on the way", async () => {
    let arrive!: (montreal: Files) => void;
    const page = await open({ ...two(), montreal: new Promise((done) => (arrive = done)) }, "08:00");
    await page.load("quebec");
    page.asked.length = 0;
    page.run("state.cityLocked = false");
    for (let i = 0; i < 4; i += 1) page.run("applyHere(-73.56, 45.5 + i / 1000, 'gps', Date.now() + i)", { i });
    arrive(two().montreal);
    await page.load("montreal");
    await page.settled();
    assert.deepEqual(page.asked, ["montreal/atlas", "montreal/trips"]);
    assert.equal(page.run("state.city"), "montreal");
  });

  it("stays, when the rider asks for a district of it, though another city was on its way", async () => {
    let arrive!: (montreal: Files) => void;
    const page = await open({ ...two(), montreal: new Promise((done) => (arrive = done)) }, "08:00");
    await page.load("quebec");
    const gone = page.load("montreal");
    page.run("switchCity('quebec', CITY_VISITS.find((visit) => visit.city === 'quebec'))");
    arrive(two().montreal);
    assert.equal(await gone, false);
    assert.equal(page.run("state.city"), "quebec");
  });

  it("does not take the rider back to the city they left while it was looking for news of it", async () => {
    const network: Record<string, Files> = two();
    const page = await open(network, "08:00");
    await page.load("quebec");
    network.quebec = files("quebec", "b", HOURLY);
    for (const asked of [false, true]) {
      const news = page.run("refreshFeeds(asked)", { asked });
      const gone = page.load("montreal");
      await Promise.all([news, gone]);
      assert.equal(page.run("state.city"), "montreal");
      assert.equal(page.box("refresh").classes.has("busy"), false);
      await page.load("quebec");
      network.quebec = files("quebec", "c", HOURLY);
    }
  });

  it("downloads nothing again while the publication is the same", async () => {
    const page = await open(two(), "08:00");
    await page.load("quebec");
    page.asked.length = 0;
    await page.run("refreshFeeds(true)");
    assert.deepEqual(page.asked, ["quebec/meta"]);
  });
});

describe("what a schedule cannot show", () => {
  it("says until when the agency has published, and where its notices are", async () => {
    const page = await open({ quebec: files("quebec", "a", HOURLY) }, "08:00");
    await page.load("quebec");
    page.run("openStop(findStop('A'))");
    assert.match(page.see("board"), /Horaires publiés par T, jusqu'au 30 septembre 2026\. Ses avis de service/);
    assert.match(page.box("board").innerHTML, /href="https:\/\/agency\.test\/avis"/);
  });

  it("does not pass a file that has ended for a day without buses", async () => {
    const page = await open({ quebec: files("quebec", "a", HOURLY, { end: "20260914" }) }, "08:00");
    await page.load("quebec");
    page.run("openStop(findStop('A'))");
    assert.match(page.see("board"), /T n'a publié aucun horaire après le 14 septembre 2026/);
  });
});

describe("the watch face", () => {
  const face = readFileSync(new URL("../../public/Transit/watch.js", import.meta.url), "utf8").replace(/^import .*$/m, "").replace(/\nsetInterval.*/, "");
  /** The face as it reads at `now`, from the link the board made. */
  const read = (href: string, now: number) => {
    const document = pageDocument();
    class FaceDate extends Date {
      constructor() {
        super(now);
      }
    }
    vm.runInNewContext(face, { document, Date: FaceDate, URLSearchParams, Array, String, remainMinutes, watchPulseFromPayload, location: { search: href.slice(href.indexOf("?")) }, localStorage: { getItem: () => null } });
    return [document.box("remain").textContent, document.box("clocks").textContent];
  };

  /** Line 1 and line 2 at the same stop: the 1 every hour on the hour, the 2 at a quarter to. What the page sends goes in `sent`. */
  const twoLines = async () => {
    const city = files("quebec", "a", HOURLY);
    const quarter = files("quebec", "a", HOURLY.map((clock) => clock.replace(":00", ":45")));
    city.atlas.routes.push({ ...quarter.atlas.routes[0]!, id: "quebec-2", shortName: "2" });
    city.trips.patterns.push({ ...quarter.trips.patterns[0]!, r: "quebec-2" });
    for (const stop of city.atlas.stops) stop.routes.push("quebec-2");
    const page = await open({ quebec: city }, "08:50");
    await page.load("quebec");
    const sent: Array<{ action: string; route?: string; clocks?: string[] }> = [];
    page.run("(send = broadcastPulse, broadcastPulse = (command) => { sent.push(command); return send(command); })", { sent });
    const last = () => {
      const { route, clocks } = sent.at(-1) ?? {};
      sent.length = 0;
      return route && `${route} ${clocks![0]}`;
    };
    return { page, last };
  };

  it("follows the board that was opened, whichever line comes next", async () => {
    const { page, last } = await twoLines();
    page.run("openStop(findStop('A'))");
    assert.equal(last(), "1 09:00");
    page.at("09:01");
    assert.equal(last(), "2 09:45");
  });

  it("stays on the line that was picked, with a board open or without", async () => {
    const { page, last } = await twoLines();
    page.run("openStop(findStop('A'))");
    for (const [clock, bus] of [["09:01", "2 09:45"], ["09:46", "2 10:45"]] as const) {
      page.run("(state.routeId = 'quebec-2', watched = 'line', pulseFromSelectedLine())");
      last();
      page.at(clock);
      assert.equal(last(), bus);
    }
    page.box("board").hidden = true;
    page.at("10:46");
    assert.equal(last(), "2 11:45");
  });

  it("stays on the trip that was started, and lets go of it at the end", async () => {
    const { page, last } = await twoLines();
    page.run("openStop(findStop('A'))");
    page.run("(state.dest = findStop('B'), openPlan(state.dest), startTrip(state.trips.findIndex((trip) => trip.legs.some((leg) => leg.kind === 'transit'))))");
    assert.equal(last(), "1 09:00");
    page.at("08:55");
    assert.equal(last(), undefined, "the board says nothing over it");
    page.run("stopTrip()");
    page.at("08:56");
    assert.equal(last(), undefined);
  });

  it("counts down to the next bus, drops those that have gone, and shows none of yesterday's", async () => {
    const page = await open({ quebec: files("quebec", "a", HOURLY) }, "08:50");
    await page.load("quebec");
    page.run("openStop(findStop('A'))");
    const href = page.box("board").innerHTML.match(/id="watch-open" href="([^"]+)"/)![1].replaceAll("&amp;", "&");
    assert.deepEqual(read(href, instant("08:50")), ["10", "09:00  10:00  11:00  12:00"]);
    assert.deepEqual(read(href, instant("10:30")), ["30", "11:00  12:00"]);
    assert.deepEqual(read(href, instant("08:50", "20260916")), ["—", "—"]);
  });
});
