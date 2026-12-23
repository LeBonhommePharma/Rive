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
import { files, instant, open, type Files } from "./small-city-testkit";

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
