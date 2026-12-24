/**
 * Live trajectories for every supported city.
 *
 * Each registry feed is downloaded from its official URL (with retries) and
 * compared to public/data/<city>/{atlas,timetable}.json. Nothing here is a
 * fixture. Stop-name strings are not compared: cdn.rtcquebec.ca has served
 * different stop_name values for the same stop id across Akamai edges
 * (0:1493 "Cartier/1493" vs "De Salaberry" on 2026-12-19). Stop ids, codes,
 * coordinates, stop sequences, polylines and timetable minutes stay exact
 * when the live zip is the same publication as the atlas (`feed_start_date`
 * === `meta.updated`).
 *
 * That host is Akamai, and on 2026-12-19 its edges disagreed: one served
 * feed_start_date 20261219 and another still served 20261218. Cache-Control
 * and `?_=` did not change the cache key (the edge answered TCP_HIT). The
 * two publications share route ids and short names, but 215 directions were
 * retimed (hop deltas from -8 to +13 minutes, not only ±1), route 13D dir 0
 * changed one stop and its polyline, and the timetable dropped about 1,600
 * trips. Comparing those fields across publications false-fails Gate A
 * (`257 (257) dir 0 hops differ at 20: atlas=1 live=0`). A ±1 hop tolerance
 * still fails on the larger retimes and on 13D. When every cache-bust attempt
 * returns a different feed_start_date, route identity stays strict and the
 * geometry, hops and timetable of the other publication are not treated as
 * bugs in this one. The comparison is directional. A live date equal to the
 * atlas is a full match. A live date strictly older than the atlas is the
 * stale-edge case above (`verdict=stale-edge`). A live date strictly newer
 * than the atlas fails: the committed atlas is behind and ingest has to
 * refresh, and Gate A does not relax. A missing or impossible date fails
 * closed the same way. The other six agencies are never on this path.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { feedCoverageEnd, montrealYyyymmdd } from "../../scripts/gtfs-coverage.mjs";
import { loadCatalogFromFile, regionsFromCatalog } from "../../scripts/gtfs-catalog.mjs";
import { StopTimes, buildPatterns, fillBlankTimes } from "../../scripts/gtfs-trips.mjs";
import {
  encodeShape,
  gtfsMinutes,
  gtfsSeconds,
} from "../../scripts/ingest-gtfs.mjs";
import {
  cacheBustUrl,
  cacheBypassCurlArgs,
  parseResponseHeaders,
  rtcAkamaiUrl,
  trajectoryPublicationDecision,
} from "../../scripts/gtfs-refresh.mjs";
import { openNetwork, type Network } from "../../public/Transit/schedule.js";
import type { Atlas, RouteDir, Timetable } from "./atlas/types";

const SUPPORTED_CITIES = ["quebec", "montreal", "sherbrooke", "trois-rivieres"];
const MAX_ZIP_BYTES = 128 * 1024 * 1024;
const PLACEHOLDER_NAME = /^(stub|stubs|placeholder|placeholders|todo|tbd|fixme|lorem( ipsum)?|xxx+|\?+|n\/a)$/i;

type Feed = {
  slug: string;
  url: string;
  publications: Array<{ url: string }>;
  agencyHint: string;
  prefix: string;
};

type Region = {
  city: string;
  name: string;
  feeds: Feed[];
};

type TripRef = {
  id: string;
  routeId: string;
  dir: 0 | 1;
  shapeId: string;
  headsign: string;
  serviceId: string;
  frequencies?: Array<{ startSec: number; endSec: number; headwaySec: number }>;
};

type CsvRow = Record<string, string>;

/** Departure minutes fit in a bitset. 4096 covers a 68-hour GTFS clock. */
const MINUTE_SPAN = 4096;

class MinuteSet {
  private bits: Uint32Array | null = null;
  private overflow: Set<number> | null = null;
  size = 0;

  add(minute: number): void {
    if (minute >= 0 && minute < MINUTE_SPAN) {
      this.bits ??= new Uint32Array(MINUTE_SPAN / 32);
      const index = minute >>> 5;
      const mask = 1 << (minute & 31);
      if ((this.bits[index] & mask) === 0) {
        this.bits[index] |= mask;
        this.size += 1;
      }
      return;
    }
    this.overflow ??= new Set();
    if (!this.overflow.has(minute)) {
      this.overflow.add(minute);
      this.size += 1;
    }
  }

  has(minute: number): boolean {
    if (minute >= 0 && minute < MINUTE_SPAN) {
      if (!this.bits) return false;
      return (this.bits[minute >>> 5] & (1 << (minute & 31))) !== 0;
    }
    return this.overflow?.has(minute) ?? false;
  }

  same(other: MinuteSet): boolean {
    if (this.size !== other.size) return false;
    const words = MINUTE_SPAN / 32;
    for (let i = 0; i < words; i++) {
      if ((this.bits?.[i] ?? 0) !== (other.bits?.[i] ?? 0)) return false;
    }
    if ((this.overflow?.size ?? 0) !== (other.overflow?.size ?? 0)) return false;
    if (this.overflow) {
      for (const minute of this.overflow) if (!other.overflow?.has(minute)) return false;
    }
    return true;
  }
}

const registryPath = join(process.cwd(), "src", "lib", "registry.json");
const catalog = loadCatalogFromFile(registryPath) as { cities: Array<{ id: string; gtfs: unknown[] }> };
const regions = regionsFromCatalog(catalog) as Region[];

function prefixed(prefix: string, id: string): string {
  if (!id) return id;
  if (!prefix) return id;
  return `${prefix}${id}`;
}

function directionIndex(raw: string): 0 | 1 {
  return Number(raw || 0) ? 1 : 0;
}

function majority(counts: Map<string, number>): string {
  let best = "";
  let n = -1;
  for (const [name, count] of counts) {
    if (count > n) {
      best = name;
      n = count;
    }
  }
  return best;
}

function assertUsableStopName(stopId: string, name: string, source: string): void {
  assert.equal(typeof name, "string", `${stopId} ${source} name`);
  const trimmed = name.trim();
  assert.ok(trimmed.length > 0, `${stopId} ${source} name is empty`);
  assert.doesNotMatch(trimmed, PLACEHOLDER_NAME, `${stopId} ${source} name is a placeholder`);
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

async function readCsv(path: string, onRow: (row: CsvRow) => void): Promise<number> {
  if (!existsSync(path)) return 0;
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  let header: string[] | null = null;
  let rows = 0;
  for await (const raw of rl) {
    if (!raw) continue;
    const cells = parseCsvLine(header ? raw : raw.replace(/^\uFEFF/, ""));
    if (!header) {
      header = cells.map((cell) => cell.trim());
      continue;
    }
    const row: CsvRow = {};
    for (let i = 0; i < header.length; i++) row[header[i]] = (cells[i] ?? "").trim();
    rows += 1;
    onRow(row);
  }
  return rows;
}

function round6(value: string): number {
  return Math.round(Number(value) * 1e6) / 1e6;
}

type FetchedZip = {
  etag: string;
  lastModified: string;
  xCache: string;
};

function curlTo(
  url: string,
  dest: string,
  options: { cacheBust: boolean; bustToken: string; headerPath: string },
): void {
  const finalUrl = options.cacheBust ? cacheBustUrl(url, options.bustToken) : url;
  execFileSync(
    "curl",
    [
      "-L",
      "--fail",
      "--retry",
      "5",
      "--retry-all-errors",
      "--retry-delay",
      "2",
      "--connect-timeout",
      "30",
      "--speed-limit",
      "1024",
      "--speed-time",
      "60",
      "--proto",
      "=https",
      "--proto-redir",
      "=https",
      "--max-filesize",
      String(MAX_ZIP_BYTES),
      "-D",
      options.headerPath,
      ...(options.cacheBust ? cacheBypassCurlArgs() : []),
      "-o",
      dest,
      finalUrl,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
}

function readFetched(headerPath: string): FetchedZip {
  if (!existsSync(headerPath)) return { etag: "", lastModified: "", xCache: "" };
  const parsed = parseResponseHeaders(readFileSync(headerPath, "utf8"));
  return {
    etag: parsed.etag || "",
    lastModified: parsed.lastModified || "",
    xCache: parsed.xCache || "",
  };
}

async function feedStartOf(dir: string): Promise<string> {
  let start = "";
  await readCsv(join(dir, "feed_info.txt"), (row) => {
    if (row.feed_start_date) start = row.feed_start_date;
  });
  return /^\d{8}$/.test(start) ? start : "";
}

/**
 * Download the official zip. RTC is fetched up to three times with cache-bust
 * headers and a fresh query token; the copy with the greatest feed_start_date
 * is kept, and a copy whose date matches `expectedStart` stops the search.
 * Other hosts keep the previous two-try failure retry and are not cache-busted
 * (a stray query string 404s some agency URLs).
 */
async function withOfficialFeed(
  url: string,
  expectedStart: string,
  run: (dir: string, fetched: FetchedZip) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "rive-traj-"));
  const bestDir = join(root, "best");
  try {
    const split = rtcAkamaiUrl(url);
    const attempts = split ? 3 : 2;
    let bestStart = "";
    let bestFetched: FetchedZip = { etag: "", lastModified: "", xCache: "" };
    let landed = false;
    let last: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const attemptDir = join(root, `attempt-${attempt}`);
      mkdirSync(attemptDir);
      const zip = join(attemptDir, "feed.zip");
      const headerPath = join(attemptDir, "headers.txt");
      try {
        curlTo(url, zip, {
          cacheBust: split,
          bustToken: `${Date.now().toString(36)}${attempt}`,
          headerPath,
        });
        execFileSync("unzip", ["-o", "-q", zip, "-d", attemptDir], { stdio: ["ignore", "ignore", "pipe"] });
        rmSync(zip, { force: true });
        if (!existsSync(join(attemptDir, "routes.txt"))) throw new Error(`official GTFS has no routes.txt: ${url}`);
        const feedStart = await feedStartOf(attemptDir);
        const fetched = readFetched(headerPath);
        const matches = /^\d{8}$/.test(expectedStart) && feedStart === expectedStart;
        const newer = /^\d{8}$/.test(feedStart) && (!bestStart || feedStart > bestStart);
        if (!landed || matches || newer) {
          rmSync(bestDir, { recursive: true, force: true });
          renameSync(attemptDir, bestDir);
          bestStart = feedStart;
          bestFetched = fetched;
          landed = true;
        } else {
          rmSync(attemptDir, { recursive: true, force: true });
        }
        if (!split || matches) break;
      } catch (error) {
        last = error;
        rmSync(attemptDir, { recursive: true, force: true });
      }
    }
    if (!landed) throw last instanceof Error ? last : new Error(`official GTFS download failed: ${url}`);
    await run(bestDir, bestFetched);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function sameSequence(label: string, stored: string[], live: string[]): void {
  if (stored.length === live.length && stored.every((id, index) => id === live[index])) return;
  const index = stored.findIndex((id, i) => id !== live[i]);
  assert.fail(
    `${label} stop sequence differs at ${index}: atlas=${stored[index] ?? "missing"} live=${live[index] ?? "missing"} (atlas ${stored.length}, live ${live.length})`,
  );
}

function sameHops(label: string, stored: number[], live: number[]): void {
  if (stored.length === live.length && stored.every((value, index) => value === live[index])) return;
  const index = stored.findIndex((value, i) => value !== live[i]);
  assert.fail(
    `${label} hops differ at ${index}: atlas=${stored[index] ?? "missing"} live=${live[index] ?? "missing"} (atlas ${stored.length}, live ${live.length})`,
  );
}

function minutesMatch(label: string, expected: Map<string, MinuteSet>, live: Map<string, MinuteSet>): void {
  const problems: string[] = [];
  const describe = (key: string, want: MinuteSet | undefined, got: MinuteSet | undefined) => {
    problems.push(`${key} atlas=${want?.size ?? 0} live=${got?.size ?? 0}`);
  };
  for (const [key, want] of expected) {
    const got = live.get(key);
    if (!got || !want.same(got)) describe(key, want, got);
    if (problems.length >= 5) break;
  }
  if (problems.length < 5) {
    for (const key of live.keys()) {
      if (!expected.has(key)) {
        describe(key, undefined, live.get(key));
        if (problems.length >= 5) break;
      }
    }
  }
  assert.equal(problems.length, 0, `${label} timetable minutes differ: ${problems.join(" | ")}`);
}

type Runs = Array<[starts: number[], run: number | number[]]>;

/** Adds the minutes at which these trips are at each of their stops, the last one too. */
function addTrips(out: Map<string, MinuteSet>, { r, d, stops, runs }: { r: string; d: number; stops: string[]; runs: string[] }, trips: Runs): void {
  const digits = (text: string) => (text.includes(",") ? text.split(",").map(Number) : [...text].map((c) => parseInt(c, 36)));
  const hops = runs.map((run) => {
    let at = 0;
    return digits(run.split("|")[0]).map((hop) => (at += hop));
  });
  stops.forEach((stop, i) => {
    const key = `${stop}\t${r}\t${d}`;
    let times = out.get(key);
    if (!times) out.set(key, (times = new MinuteSet()));
    for (const [starts, run] of trips) starts.forEach((start, j) => times.add(start + hops[Array.isArray(run) ? run[j] : run][i]));
  });
}

/**
 * The minutes riders are sent. Trips on a service past the atlas's own belong to
 * the publication before or after this one.
 */
function shippedMinutes(net: Network, atlas: Atlas, routes: Map<string, unknown>): Map<string, MinuteSet> {
  const out = new Map<string, MinuteSet>();
  for (const { packed } of net.patterns) {
    if (!routes.has(packed.r)) continue;
    const trips = (packed.t as Array<[number[], ...Runs[number]]>)
      .filter(([services]) => services.some((service) => service < atlas.services.length))
      .map(([, starts, run]): Runs[number] => [starts, run]);
    if (trips.length > 0) addTrips(out, { r: packed.r, d: packed.d, stops: packed.s.map((stop: number) => net.stopIds[stop]), runs: packed.k }, trips);
  }
  return out;
}

/**
 * The minutes the feed gives them: the times it leaves blank filled in, a line
 * that runs every so often written out, a trip whose clock runs backwards left
 * out, and no service that has no date left.
 */
function feedMinutes(patterns: ReturnType<typeof buildPatterns>["patterns"], atlas: Atlas, net: Network): Map<string, MinuteSet> {
  const running = new Set(atlas.services.filter((_, i) => net.services[i].includes("1")));
  const out = new Map<string, MinuteSet>();
  for (const { r, d, stops, runs, services } of patterns as Array<{ r: string; d: number; stops: string[]; runs: Map<string, number>; services: Map<string, Map<string, [number, number]>> }>) {
    const trips = [...services].filter(([id]) => running.has(id)).flatMap(([, departures]) => [...departures.values()].map(([start, run]): Runs[number] => [[start], run]));
    if (trips.length > 0) addTrips(out, { r, d, stops, runs: [...runs.keys()] }, trips);
  }
  return out;
}

async function validateFeed(region: Region, feed: Feed, atlas: Atlas, timetable: Timetable, net: Network, today: string): Promise<void> {
  // meta.updated is the primary feed's feed_start_date. RTC is Québec's primary
  // and the only host whose edges serve two publications at once.
  const rtcPrimary = feed.slug === region.feeds[0]?.slug && rtcAkamaiUrl(feed.url);
  const expectedStart = rtcPrimary ? atlas.meta.updated : "";
  const agencyMeta = atlas.meta.agencies?.find((agency) => agency.id === feed.agencyHint);
  assert.ok(agencyMeta, `${region.city} atlas is missing agency ${feed.agencyHint}`);
  // An agency that files each season apart has two official addresses around a
  // change of season. The atlas says which one it was built from.
  const source = agencyMeta.sourceUrl;
  assert.ok(
    feed.publications.some((publication) => publication.url === source),
    `${feed.agencyHint} atlas was built from ${source}, which the registry does not list`,
  );
  await withOfficialFeed(source, expectedStart, async (dir, fetched) => {
    const feedInfo: CsvRow = {};
    await readCsv(join(dir, "feed_info.txt"), (row) => Object.assign(feedInfo, row));

    let derivedStart = "";
    let derivedEnd = "";
    await readCsv(join(dir, "calendar.txt"), (row) => {
      if (row.start_date && (!derivedStart || row.start_date < derivedStart)) derivedStart = row.start_date;
      if (row.end_date && row.end_date > derivedEnd) derivedEnd = row.end_date;
    });
    await readCsv(join(dir, "calendar_dates.txt"), (row) => {
      if (!/^\d{8}$/.test(row.date)) return;
      if (!derivedStart || row.date < derivedStart) derivedStart = row.date;
      if (row.date > derivedEnd) derivedEnd = row.date;
    });
    const feedStart = feedInfo.feed_start_date || derivedStart;
    const coverageEnd = feedCoverageEnd(feedInfo.feed_end_date, derivedEnd) || derivedEnd;
    assert.match(feedStart, /^\d{8}$/, `${feed.agencyHint} has no feed start date`);
    assert.match(coverageEnd, /^\d{8}$/, `${feed.agencyHint} has no feed end date`);
    assert.ok(
      coverageEnd >= today,
      `${region.city}/${feed.agencyHint} coverage ends ${coverageEnd}, before today ${today} (America/Montreal)`,
    );

    const liveRoutes = new Map<string, { shortName: string }>();
    await readCsv(join(dir, "routes.txt"), (row) => {
      const id = prefixed(feed.prefix, row.route_id);
      liveRoutes.set(id, { shortName: row.route_short_name || row.route_id });
    });
    assert.ok(liveRoutes.size > 0, `${feed.agencyHint} published no routes`);

    const decision = trajectoryPublicationDecision({
      rtcPrimary,
      liveStart: feedStart,
      atlasStart: atlas.meta.updated,
    });
    if (decision.mode === "fail") {
      assert.fail(`${region.city}/${feed.agencyHint}: ${decision.message}`);
    }
    if (decision.relax) {
      // Stale CDN edge: live feed_start_date is strictly older than the
      // committed atlas. Route identity is stable across the 20261218 /
      // 20261219 RTC split and a missing route is still a bug. Stop sequences,
      // polylines, hops and timetable minutes are not: those moved with the
      // publication (13D's stop and shape, hop deltas up to 13 minutes).
      // A newer live feed never reaches this branch.
      const atlasRoutes = atlas.routes.filter((route) => route.agencyId === feed.agencyHint);
      assert.equal(atlasRoutes.length, liveRoutes.size, `${feed.agencyHint} route count`);
      const atlasById = new Map(atlasRoutes.map((route) => [route.id, route]));
      for (const [routeId, liveRoute] of liveRoutes) {
        const stored = atlasById.get(routeId);
        assert.ok(stored, `${feed.agencyHint} atlas missing route ${routeId}`);
        assert.equal(stored.shortName, liveRoute.shortName, `${routeId} shortName`);
        assert.equal(stored.agencyId, feed.agencyHint, `${routeId} agency`);
      }
      console.log(
        `TRAJECTORY ${region.city} | ${feed.agencyHint} | live=${decision.liveDate} atlas=${decision.atlasDate} | routes=${liveRoutes.size} | etag=${fetched.etag || "-"} | last-modified=${fetched.lastModified || "-"} | x-cache=${fetched.xCache || "-"} | verdict=stale-edge`,
      );
      return;
    }

    const trips: TripRef[] = [];
    const shapeVotes = new Map<string, Map<string, number>>();
    const headsignVotes = new Map<string, Map<string, number>>();
    await readCsv(join(dir, "trips.txt"), (row) => {
      const routeId = prefixed(feed.prefix, row.route_id);
      if (!liveRoutes.has(routeId)) return;
      const dirIndex = directionIndex(row.direction_id);
      const shapeId = prefixed(feed.prefix, row.shape_id || "");
      const headsign = row.trip_headsign || "";
      const trip: TripRef = {
        id: prefixed(feed.prefix, row.trip_id),
        routeId,
        dir: dirIndex,
        shapeId,
        headsign,
        serviceId: prefixed(feed.prefix, row.service_id),
      };
      trips.push(trip);
      const skey = `${routeId}|${dirIndex}`;
      if (shapeId) {
        const votes = shapeVotes.get(skey) || new Map<string, number>();
        votes.set(shapeId, (votes.get(shapeId) || 0) + 1);
        shapeVotes.set(skey, votes);
      }
      if (headsign) {
        const votes = headsignVotes.get(skey) || new Map<string, number>();
        votes.set(headsign, (votes.get(headsign) || 0) + 1);
        headsignVotes.set(skey, votes);
      }
    });

    const chosenShape = new Map<string, string>();
    for (const [skey, votes] of shapeVotes) {
      let best = "";
      let n = -1;
      for (const [id, count] of votes) {
        if (count > n) {
          best = id;
          n = count;
        }
      }
      if (!best) continue;
      chosenShape.set(skey, best);
    }

    const representative = new Map<string, string>();
    const tripById = new Map(trips.map((trip, index) => [trip.id, { ...trip, index }]));
    for (const trip of trips) {
      const skey = `${trip.routeId}|${trip.dir}`;
      if (representative.has(skey)) continue;
      const chosen = chosenShape.get(skey);
      if (chosen && trip.shapeId !== chosen) continue;
      representative.set(skey, trip.id);
    }
    await readCsv(join(dir, "frequencies.txt"), (row) => {
      const trip = trips[tripById.get(prefixed(feed.prefix, row.trip_id))?.index ?? -1];
      const [startSec, endSec] = [gtfsSeconds(row.start_time), gtfsSeconds(row.end_time)];
      if (trip && startSec != null && endSec != null) (trip.frequencies ??= []).push({ startSec, endSec, headwaySec: Number(row.headway_secs) });
    });

    const shapePoints = new Map<string, Array<[number, number, number]>>();
    const wantedShapes = new Set(chosenShape.values());
    await readCsv(join(dir, "shapes.txt"), (row) => {
      const shapeId = prefixed(feed.prefix, row.shape_id);
      if (!wantedShapes.has(shapeId)) return;
      const lat = Number(row.shape_pt_lat);
      const lon = Number(row.shape_pt_lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      const list = shapePoints.get(shapeId) || [];
      list.push([Number(row.shape_pt_sequence || 0), lon, lat]);
      shapePoints.set(shapeId, list);
    });
    const shapeLine = new Map<string, string>();
    const shapeCount = new Map<string, number>();
    for (const [shapeId, points] of shapePoints) {
      shapeCount.set(shapeId, points.length);
      shapeLine.set(shapeId, encodeShape(points));
    }
    shapePoints.clear();

    const wantedTrips = new Set(representative.values());
    const tripStops = new Map<string, Array<{ seq: number; stopId: string; min: number }>>();
    const liveMinutes = new Map<string, MinuteSet>();
    const stopTimes = new StopTimes();
    const stopIds: string[] = [];
    const stopNumber = new Map<string, number>();
    await readCsv(join(dir, "stop_times.txt"), (row) => {
      const trip = tripById.get(prefixed(feed.prefix, row.trip_id));
      if (!trip) return;
      const stopId = prefixed(feed.prefix, row.stop_id);
      const dep = gtfsMinutes(row.departure_time || row.arrival_time);
      const seq = Number(row.stop_sequence || 0);
      if (stopId) {
        let number = stopNumber.get(stopId);
        if (number === undefined) stopNumber.set(stopId, (number = stopIds.push(stopId) - 1));
        stopTimes.add(trip.index, number, seq, gtfsMinutes(row.arrival_time), gtfsMinutes(row.departure_time), row.pickup_type === "1", row.drop_off_type === "1");
      }
      if (stopId && dep != null) {
        const key = `${stopId}\t${trip.routeId}\t${trip.dir}`;
        let times = liveMinutes.get(key);
        if (!times) {
          times = new MinuteSet();
          liveMinutes.set(key, times);
        }
        times.add(dep);
      }
      const tripId = prefixed(feed.prefix, row.trip_id);
      if (wantedTrips.has(tripId)) {
        const arr = gtfsMinutes(row.arrival_time || row.departure_time);
        const list = tripStops.get(tripId) || [];
        list.push({ seq, stopId, min: arr ?? -1 });
        tripStops.set(tripId, list);
      }
    });

    const sequenceOf = (tripId: string): { stops: string[]; hops: number[] } => {
      const rows = (tripStops.get(tripId) || []).slice().sort((a, b) => a.seq - b.seq);
      const stops = rows.map((row) => row.stopId);
      const minutes = rows.map((row) => row.min);
      fillBlankTimes(minutes, minutes.slice());
      const hops = minutes.slice(1).map((minute, i) => Math.max(0, Math.max(0, minute) - Math.max(0, minutes[i])));
      return { stops, hops };
    };

    const atlasRoutes = atlas.routes.filter((route) => route.agencyId === feed.agencyHint);
    assert.equal(atlasRoutes.length, liveRoutes.size, `${feed.agencyHint} route count`);
    const atlasById = new Map(atlasRoutes.map((route) => [route.id, route]));
    const sequenceStopIds = new Set<string>();
    let directions = 0;

    for (const [routeId, liveRoute] of liveRoutes) {
      const stored = atlasById.get(routeId);
      assert.ok(stored, `${feed.agencyHint} atlas missing route ${routeId}`);
      assert.equal(stored.shortName, liveRoute.shortName, `${routeId} shortName`);
      assert.equal(stored.agencyId, feed.agencyHint, `${routeId} agency`);
      let liveDirs = 0;
      for (const dir of [0, 1] as const) {
        const skey = `${routeId}|${dir}`;
        const tripId = representative.get(skey);
        const shapeId = chosenShape.get(skey) || "";
        if (!tripId && !shapeId) continue;
        liveDirs += 1;
        directions += 1;
        const pattern = tripId ? sequenceOf(tripId) : { stops: [] as string[], hops: [] as number[] };
        const storedDir: RouteDir | undefined = stored.dirs.find((item) => item.id === dir);
        assert.ok(storedDir, `${stored.shortName} (${routeId}) missing direction ${dir}`);
        assert.equal(storedDir.headsign, majority(headsignVotes.get(skey) || new Map()), `${routeId} dir ${dir} headsign`);
        const encoded = shapeId ? shapeLine.get(shapeId) || "" : "";
        const pointCount = shapeId ? shapeCount.get(shapeId) ?? 0 : 0;
        if (pointCount > 0) {
          assert.ok(encoded.length > 0, `${routeId} dir ${dir} shape ${shapeId} encoded empty`);
        }
        if (storedDir.line !== encoded) {
          assert.fail(
            `${stored.shortName} (${routeId}) dir ${dir} shape ${shapeId} polyline differs (atlas ${storedDir.line.length} chars, live ${encoded.length} chars)`,
          );
        }
        sameSequence(`${stored.shortName} (${routeId}) dir ${dir}`, storedDir.stops, pattern.stops);
        sameHops(`${stored.shortName} (${routeId}) dir ${dir}`, storedDir.hops, pattern.hops);
        for (const stopId of pattern.stops) sequenceStopIds.add(stopId);
      }
      assert.equal(stored.dirs.length, liveDirs, `${routeId} direction count`);
    }

    assert.ok(directions > 0, `${feed.agencyHint} has no trajectories`);
    const drawn = atlasRoutes.reduce((count, route) => count + route.dirs.filter((dir) => dir.line.length > 0).length, 0);
    assert.ok(drawn > 0, `${feed.agencyHint} shipped no polylines`);

    const stopsById = new Map(atlas.stops.map((stop) => [stop.id, stop]));
    const seenStops = new Set<string>();
    await readCsv(join(dir, "stops.txt"), (row) => {
      const stopId = prefixed(feed.prefix, row.stop_id);
      if (!sequenceStopIds.has(stopId)) return;
      seenStops.add(stopId);
      const stored = stopsById.get(stopId);
      assert.ok(stored, `${feed.agencyHint} atlas missing stop ${stopId}`);
      assertUsableStopName(stopId, stored.name, "atlas");
      assertUsableStopName(stopId, row.stop_name, "live feed");
      const liveCode = row.stop_code || undefined;
      assert.equal(stored.code, liveCode, `${stopId} code`);
      assert.equal(stored.lat, round6(row.stop_lat), `${stopId} lat`);
      assert.equal(stored.lon, round6(row.stop_lon), `${stopId} lon`);
    });
    for (const stopId of sequenceStopIds) {
      assert.equal(seenStops.has(stopId), true, `${feed.agencyHint} live stops.txt missing ${stopId}`);
    }

    const atlasStops = atlas.stops.filter((stop) => stop.agencyId === feed.agencyHint).length;
    assert.ok(atlasStops > 0, `${feed.agencyHint} atlas has no stops`);

    const expectedMinutes = new Map<string, MinuteSet>();
    for (const [stopId, rows] of Object.entries(timetable)) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!liveRoutes.has(row.r)) continue;
        const key = `${stopId}\t${row.r}\t${row.d}`;
        let times = expectedMinutes.get(key);
        if (!times) times = new MinuteSet();
        for (const minute of row.t) {
          if (!Number.isInteger(minute)) {
            assert.fail(`${feed.agencyHint} timetable ${key} has a non-integer minute`);
          }
          times.add(minute);
        }
        if (times.size > 0) expectedMinutes.set(key, times);
      }
    }
    assert.ok(expectedMinutes.size > 0, `${feed.agencyHint} timetable has no departures`);
    minutesMatch(`${region.city}/${feed.agencyHint}`, expectedMinutes, liveMinutes);
    const { patterns } = buildPatterns({ trips, stopTimes, stopIds });
    minutesMatch(`${region.city}/${feed.agencyHint} trips.json`, shippedMinutes(net, atlas, liveRoutes), feedMinutes(patterns, atlas, net));

    console.log(
      `TRAJECTORY ${region.city} | ${feed.agencyHint} | ${feedStart}..${coverageEnd} | routes=${liveRoutes.size} | stops=${atlasStops} | directions=${directions} | etag=${fetched.etag || "-"} | last-modified=${fetched.lastModified || "-"} | x-cache=${fetched.xCache || "-"} | verdict=match`,
    );
  });
}

describe("live GTFS trajectories for every supported city", { concurrency: false }, () => {
  it("registry lists quebec, montreal, sherbrooke and trois-rivieres", () => {
    assert.deepEqual(
      regions.map((region) => region.city),
      SUPPORTED_CITIES,
    );
    assert.deepEqual(
      catalog.cities.map((city) => city.id),
      SUPPORTED_CITIES,
    );
    for (const region of regions) {
      assert.ok(region.feeds.length > 0, `${region.city} has no feeds`);
      for (const feed of region.feeds) {
        assert.match(feed.url, /^https:\/\//, `${feed.slug} url`);
      }
    }
  });

  for (const region of regions) {
    it(
      `${region.city} matches every official feed's routes, stop sequences, polylines and timetables`,
      { timeout: 600_000 },
      async () => {
        const root = join(process.cwd(), "public", "data", region.city);
        const atlas = JSON.parse(readFileSync(join(root, "atlas.json"), "utf8")) as Atlas;
        const timetable = JSON.parse(readFileSync(join(root, "timetable.json"), "utf8")) as Timetable;
        const net = openNetwork(atlas, JSON.parse(readFileSync(join(root, "trips.json"), "utf8")));
        assert.equal(atlas.meta.city, region.city);
        const today = montrealYyyymmdd();
        assert.match(atlas.meta.end, /^\d{8}$/, `${region.city} meta.end`);
        assert.ok(atlas.meta.end >= today, `${region.city} atlas coverage ${atlas.meta.end} is before ${today}`);
        const slugs = new Set<string>();
        for (const feed of region.feeds) {
          assert.equal(slugs.has(feed.slug), false, `${region.city} duplicate feed ${feed.slug}`);
          slugs.add(feed.slug);
          await validateFeed(region, feed, atlas, timetable, net, today);
        }
      },
    );
  }
});
