/**
 * The whole ingest, run as the refresh workflow runs it, on small feeds in a
 * directory of its own. The network is not touched: the archives are put where
 * a download would have left them.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { boardAt, clockOn, findJourneys, instantOf, openNetwork, ridePath } from "../public/Transit/schedule.js";
import { archiveName } from "./gtfs-catalog.mjs";
import { montrealYyyymmdd } from "./gtfs-coverage.mjs";
import { stampOf, utcDay } from "./gtfs-trips.mjs";
import { encodeShape } from "./ingest-gtfs.mjs";

const TODAY = utcDay(montrealYyyymmdd());
const URLS = ["https://agency.test/autumn.zip", "https://agency.test/winter.zip"];
const homes = [];
after(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

const csv = (rows) => rows.map((row) => row.join(",")).join("\n") + "\n";

/** A line that turns at a corner, every day from one date to another, at the given times. */
function feed({ from, until, times, stop = (id) => id, route = "1", rows = true }) {
  const names = ["Nord", "Centre", "Sud"];
  return {
    "agency.txt": csv([["agency_id", "agency_name", "agency_url", "agency_timezone"], ["A", "Agence", "https://agency.test", "America/Montreal"]]),
    "routes.txt": csv([["route_id", "agency_id", "route_short_name", "route_long_name", "route_type"], [route, "A", "1", "Ligne", 3]]),
    "stops.txt": csv([["stop_id", "stop_code", "stop_name", "stop_lat", "stop_lon"], ...names.map((name, i) => [stop(String(i + 1)), 100 + i, name, 46.34 - i / 100, -72.54 + (i === 2 ? 0.01 : 0)])]),
    "calendar.txt": csv([
      ["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "start_date", "end_date"],
      ["S", 1, 1, 1, 1, 1, 1, 1, stampOf(from), stampOf(until)],
    ]),
    "shapes.txt": csv([
      ["shape_id", "shape_pt_sequence", "shape_pt_lat", "shape_pt_lon"],
      ["s", 1, 46.34, -72.54], ["s", 2, 46.33, -72.54], ["s", 3, 46.32, -72.54], ["s", 4, 46.32, -72.53],
    ]),
    "trips.txt": csv([["route_id", "service_id", "trip_id", "trip_headsign", "direction_id", "shape_id"], ...times.map((_, i) => [route, "S", `t${i}`, "Sud", 0, "s"])]),
    "stop_times.txt": csv([
      ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"],
      ...(rows ? times : []).flatMap((hour, i) => names.map((_, k) => [`t${i}`, `${hour}:0${k}:00`, `${hour}:0${k}:00`, stop(String(k + 1)), k + 1])),
    ]),
  };
}

function home(addresses) {
  const root = mkdtempSync(join(tmpdir(), "rive-ingest-"));
  homes.push(root);
  cpSync(fileURLToPath(new URL(".", import.meta.url)), join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  mkdirSync(join(root, ".cache", "gtfs"), { recursive: true });
  const [url, next] = addresses;
  const gtfs = [{ agency: "A", slug: "a", prefix: "", url, ...(next ? { next: { url: next } } : {}), licenseUrl: "https://agency.test", attribution: "" }];
  writeFileSync(join(root, "src", "lib", "registry.json"), JSON.stringify({ cities: [{ id: "ville", name: "Ville", center: [-72.54, 46.33], zoom: 13, gtfs }] }));

  return {
    /** Leave an archive as a download would, in place of the one before it. */
    receive(url, files) {
      const dir = mkdtempSync(join(root, "feed-"));
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      const zip = join(root, ".cache", "gtfs", archiveName("a", url));
      rmSync(zip, { force: true });
      rmSync(zip.replace(/\.zip$/, ""), { recursive: true, force: true });
      execFileSync("zip", ["-q", "-j", zip, ...readdirSync(dir).map((name) => join(dir, name))]);
      writeFileSync(`${zip}.fetched.json`, JSON.stringify({ url, fetchedAt: new Date().toISOString() }));
    },
    ingest: () => spawnSync(process.execPath, ["scripts/ingest-gtfs.mjs"], { cwd: root, encoding: "utf8" }),
    text: (name) => readFileSync(join(root, "public", "data", "ville", name), "utf8"),
    open() {
      const [atlas, trips, meta] = ["atlas.json", "trips.json", "meta.json"].map((name) => JSON.parse(this.text(name)));
      assert.ok(atlas.meta.build, "a set has a name");
      assert.deepEqual([trips.build, meta.build], [atlas.meta.build, atlas.meta.build], "and every file of it bears that name");
      return openNetwork(atlas, trips);
    },
  };
}

/** The departures at the first stop from midnight on a day. */
function board(net, day) {
  const stop = net.stops.get("1");
  return boardAt(net, stop, clockOn(net, instantOf(day, 0))).filter((row) => !row.tomorrow).flatMap((row) => row.times);
}

describe("the ingest", () => {
  it("reads both files around a change of season, each for its own days, and draws the lines of both", () => {
    const city = home(URLS);
    const change = TODAY + 3;
    city.receive(URLS[0], feed({ from: TODAY - 30, until: change - 1, times: ["08"] }));
    // The winter file numbers its lines and its stops afresh. The code on the pole is the same.
    city.receive(URLS[1], feed({ from: change, until: change + 60, times: ["09"], stop: (id) => `0:${id}`, route: "hiver-1" }));
    const run = city.ingest();
    assert.equal(run.status, 0, run.stderr);

    const net = city.open();
    assert.deepEqual(board(net, change - 1), [8 * 60]);
    assert.deepEqual(board(net, change), [9 * 60]);
    for (const day of [change - 1, change]) {
      const [from, to] = ["1", "3"].map((id) => ({ ...net.stops.get(id), stopId: id }));
      const [journey] = findJourneys(net, { from, to, clock: clockOn(net, instantOf(day, 7 * 60)) });
      const corner = [-72.54, 46.32];
      const drawn = ridePath(net, journey.legs.find((leg) => leg.kind === "transit"), () => [[-72.54, 46.34], corner, [-72.53, 46.32]]);
      assert.ok(drawn.some((point) => String(point) === String(corner)), "the ride turns the corner between two stops");
    }
  });

  it("believes one file only, the later one, when both start on the same day", () => {
    const city = home(URLS);
    city.receive(URLS[0], feed({ from: TODAY - 5, until: TODAY + 60, times: ["08", "10"] }));
    city.receive(URLS[1], feed({ from: TODAY - 5, until: TODAY + 60, times: ["09"] }));
    const run = city.ingest();
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(board(city.open(), TODAY), [9 * 60]);
  });

  it("keeps tonight's buses when an agency puts tomorrow's file in the place of today's", () => {
    const city = home(URLS.slice(0, 1));
    city.receive(URLS[0], feed({ from: TODAY - 30, until: TODAY + 30, times: ["08", "25"] }));
    assert.equal(city.ingest().status, 0);
    city.receive(URLS[0], feed({ from: TODAY + 1, until: TODAY + 60, times: ["09"] }));
    const run = city.ingest();
    assert.equal(run.status, 0, run.stderr);

    const net = city.open();
    assert.deepEqual(board(net, TODAY), [60, 8 * 60]);
    assert.deepEqual(board(net, TODAY + 1), [60, 9 * 60], "the last bus of tonight, then tomorrow's own");
    assert.deepEqual(board(net, TODAY + 2), [9 * 60]);
  });

  it("writes the index to the letter as the refresh workflow puts it back when nothing changed", () => {
    const city = home(URLS.slice(0, 1));
    city.receive(URLS[0], feed({ from: TODAY - 30, until: TODAY + 30, times: ["08"] }));
    assert.equal(city.ingest().status, 0);
    const index = city.text("../index.json");
    assert.equal(index, `${JSON.stringify(JSON.parse(index), null, 2)}\n`, "one byte apart is a commit, and a publish, for nothing");
  });

  it("refuses a file without a bus in it, and leaves what riders have alone", () => {
    const city = home(URLS.slice(0, 1));
    city.receive(URLS[0], feed({ from: TODAY - 30, until: TODAY + 30, times: ["08"] }));
    assert.equal(city.ingest().status, 0);
    const files = ["atlas.json", "trips.json", "timetable.json", "meta.json"];
    const before = files.map(city.text);
    city.receive(URLS[0], feed({ from: TODAY - 30, until: TODAY + 30, times: ["08"], rows: false }));
    const run = city.ingest();
    assert.equal(run.status, 1);
    assert.match(run.stdout + run.stderr, /no rows in stop_times\.txt/);
    assert.deepEqual(files.map(city.text), before);
  });
});

describe("a line's drawing", () => {
  const points = (list) => list.map(([lon, lat], i) => [i, lon, lat]);

  it("keeps every corner and leaves out what the format cannot show", () => {
    const corner = [[-72.54, 46.34], [-72.54, 46.33], [-72.53, 46.33]];
    const inLine = [corner[0], [-72.54, 46.335], [-72.540004, 46.333], corner[1], corner[2]];
    assert.equal(encodeShape(points(inLine)), encodeShape(points(corner)));
    const nudged = [corner[0], [-72.54003, 46.335], corner[1], corner[2]];
    assert.notEqual(encodeShape(points(nudged)), encodeShape(points(corner)), "three steps to the side is a bend");
    assert.equal(encodeShape(points(corner).reverse()), encodeShape(points(corner)), "in the agency's order, whatever the file's");
    assert.equal(encodeShape([]), "");
  });
});
