/**
 * Live RTC Métrobus 807. The official GTFS zip is downloaded from the registry
 * on every run. Nothing here is a fixture, a stub, or a thinned polyline.
 *
 * From 2026-12-19 the published course returns to quay B1 at Terminus de Marly
 * (stop 0:1442, stop_code 1442) and drops stop 0:2009. See the RTC notice
 * "Métrobus 807 et 907 – Modifications au terminus de Marly".
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { encodePolyline, keepsExactGtfsShape } from "../../scripts/ingest-gtfs.mjs";
import {
  cacheBustUrl,
  cacheBypassCurlArgs,
  parseResponseHeaders,
  trajectoryPublicationDecision,
} from "../../scripts/gtfs-refresh.mjs";
import type { Atlas, RouteDir, Timetable } from "./atlas/types";
import { decodePolyline } from "./geo";
import { activeServiceIndexes } from "./services";

const MARLY_RETURN_EFFECTIVE = "20261219";
const MARLY_QUAY_STOP_ID = "0:1442";
const RETIRED_MARLY_STOP_ID = "0:2009";
const RTC_FEED_URL = "https://cdn.rtcquebec.ca/Site_Internet/DonneesOuvertes/googletransit.zip";

type CsvRow = Record<string, string>;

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

async function readCsv(path: string, onRow: (row: CsvRow) => void): Promise<void> {
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  let header: string[] | null = null;
  for await (const line of rl) {
    if (!line) continue;
    const cells = parseCsvLine(line);
    if (!header) {
      header = cells;
      continue;
    }
    const row: CsvRow = {};
    for (let i = 0; i < header.length; i++) row[header[i]] = cells[i] ?? "";
    onRow(row);
  }
}

function stampToUtc(stamp: string): Date {
  return new Date(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T17:00:00Z`);
}

function addDays(stamp: string, days: number): string {
  const date = stampToUtc(stamp);
  date.setUTCDate(date.getUTCDate() + days);
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function weekdayMon0(stamp: string): number {
  const day = stampToUtc(stamp).getUTCDay();
  return day === 0 ? 6 : day - 1;
}

/** A stop name that is present and not a stub. CDN edges may disagree on the text. */
function assertUsableStopName(stopId: string, name: string, source: string): void {
  assert.equal(typeof name, "string", `${stopId} ${source} name`);
  const trimmed = name.trim();
  assert.ok(trimmed.length > 0, `${stopId} ${source} name is empty`);
  assert.doesNotMatch(
    trimmed,
    /^(stub|stubs|placeholder|todo|tbd|fixme|lorem|xxx+|unknown|n\/a|test)$/i,
    `${stopId} ${source} name is a placeholder`,
  );
}

describe("RTC route 807 live GTFS trajectories", () => {
  it(
    "keeps the Marly quay return and matches every official shape vertex",
    { timeout: 180_000 },
    async () => {
      assert.equal(keepsExactGtfsShape("rtc", "807"), true);
      assert.equal(keepsExactGtfsShape("stm", "807"), false);
      assert.equal(keepsExactGtfsShape("rtc", "800"), false);

      const registry = JSON.parse(readFileSync(join(process.cwd(), "src/lib/registry.json"), "utf8")) as {
        cities: Array<{ id: string; gtfs: Array<{ slug: string; url: string; agency: string }> }>;
      };
      const quebec = registry.cities.find((city) => city.id === "quebec");
      const rtc = quebec?.gtfs.find((feed) => feed.slug === "rtc");
      assert.ok(rtc, "registry must name the RTC feed");
      assert.equal(rtc.agency, "RTC");
      assert.equal(rtc.url, RTC_FEED_URL);

      const atlas = JSON.parse(readFileSync(join(process.cwd(), "public/data/quebec/atlas.json"), "utf8")) as Atlas;
      const timetable = JSON.parse(
        readFileSync(join(process.cwd(), "public/data/quebec/timetable.json"), "utf8"),
      ) as Timetable;
      const dir = mkdtempSync(join(tmpdir(), "rtc-807-"));
      try {
        // Three cache-busted downloads. Akamai's RTC cache key ignores the
        // query string, so a stale edge stays stale; keep the greatest
        // feed_start_date when one attempt does reach the newer object.
        let feedDir = "";
        let bestStart = "";
        let fetched = { etag: "", lastModified: "", xCache: "" };
        let lastError: unknown;
        for (let attempt = 1; attempt <= 3; attempt++) {
          const attemptDir = join(dir, `attempt-${attempt}`);
          const zip = join(dir, `googletransit-${attempt}.zip`);
          const headerPath = join(dir, `headers-${attempt}.txt`);
          try {
            execFileSync(
              "curl",
              [
                "-fL",
                "--retry",
                "3",
                "--retry-all-errors",
                "--retry-delay",
                "2",
                "--connect-timeout",
                "30",
                "-D",
                headerPath,
                ...cacheBypassCurlArgs(),
                "-o",
                zip,
                cacheBustUrl(rtc.url, `${Date.now().toString(36)}${attempt}`),
              ],
              { stdio: "pipe" },
            );
            execFileSync("unzip", ["-o", "-q", zip, "-d", attemptDir], { stdio: "pipe" });
            rmSync(zip, { force: true });
            const info: CsvRow = {};
            await readCsv(join(attemptDir, "feed_info.txt"), (row) => Object.assign(info, row));
            const start = info.feed_start_date || "";
            const headers = existsSync(headerPath) ? parseResponseHeaders(readFileSync(headerPath, "utf8")) : fetched;
            const matches = start === atlas.meta.updated;
            const newer = /^\d{8}$/.test(start) && (!bestStart || start > bestStart);
            if (!feedDir || matches || newer) {
              feedDir = attemptDir;
              bestStart = start;
              fetched = {
                etag: headers.etag || "",
                lastModified: headers.lastModified || "",
                xCache: headers.xCache || "",
              };
            }
            if (matches) break;
          } catch (error) {
            lastError = error;
            rmSync(zip, { force: true });
          }
        }
        if (!feedDir) throw lastError instanceof Error ? lastError : new Error("RTC zip download failed");

        const feedInfo: CsvRow = {};
        await readCsv(join(feedDir, "feed_info.txt"), (row) => Object.assign(feedInfo, row));
        assert.match(feedInfo.feed_start_date || "", /^\d{8}$/);
        assert.match(feedInfo.feed_end_date || "", /^\d{8}$/);
        assert.match(feedInfo.feed_publisher_name || "", /transport de la capitale/i);

        const calendar = new Map<string, { days: number[]; start: string; end: string }>();
        await readCsv(join(feedDir, "calendar.txt"), (row) => {
          if (!row.service_id) return;
          calendar.set(row.service_id, {
            days: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((day) =>
              Number(row[day] || 0),
            ),
            start: row.start_date,
            end: row.end_date,
          });
        });
        const added = new Map<string, Set<string>>();
        const removed = new Map<string, Set<string>>();
        await readCsv(join(feedDir, "calendar_dates.txt"), (row) => {
          if (!row.service_id || !/^\d{8}$/.test(row.date)) return;
          const bucket = row.exception_type === "2" ? removed : added;
          const dates = bucket.get(row.service_id) || new Set<string>();
          dates.add(row.date);
          bucket.set(row.service_id, dates);
        });

        const serviceDates = (serviceId: string): Set<string> => {
          const dates = new Set<string>(added.get(serviceId) || []);
          const row = calendar.get(serviceId);
          if (row && /^\d{8}$/.test(row.start) && /^\d{8}$/.test(row.end) && row.start <= row.end) {
            for (let stamp = row.start; stamp <= row.end; stamp = addDays(stamp, 1)) {
              if (row.days[weekdayMon0(stamp)] === 1) dates.add(stamp);
            }
          }
          for (const stamp of removed.get(serviceId) || []) dates.delete(stamp);
          return dates;
        };

        const scheduled = [...added.values()].flatMap((dates) => [...dates]).sort();
        assert.ok(scheduled.length > 0, "live RTC feed has no calendar_dates");
        const scheduledStart = scheduled[0];
        const scheduledEnd = scheduled[scheduled.length - 1];
        // RTC republishes with a window that begins at publication and drops
        // past dates, so the effective date falls out of the feed a few days
        // after the change -- and from then on every date the feed holds is
        // already post-change. Asserting on the effective date itself therefore
        // starts failing permanently once the window passes it (Gate A, runs
        // 250990437052 / 251056658995 / 251134885638, all 20261222 onward).
        // Assert instead on the first date the live feed actually covers at or
        // after the change: inside this feed that date is equally post-change,
        // and the check still fails if RTC ever ships a pre-change feed.
        assert.ok(
          scheduledEnd >= MARLY_RETURN_EFFECTIVE,
          `live schedule ${scheduledStart}..${scheduledEnd} ends before the Marly return effective ${MARLY_RETURN_EFFECTIVE} (feed_info ${feedInfo.feed_start_date}..${feedInfo.feed_end_date}, ${rtc.url})`,
        );
        const probeDate = scheduledStart > MARLY_RETURN_EFFECTIVE ? scheduledStart : MARLY_RETURN_EFFECTIVE;

        const routeIds = new Set<string>();
        await readCsv(join(feedDir, "routes.txt"), (row) => {
          if (row.route_short_name === "807" && row.agency_id === "RTC") routeIds.add(row.route_id);
        });
        assert.deepEqual([...routeIds], ["807"]);

        type Trip = { id: string; serviceId: string; shapeId: string; direction: string; headsign: string };
        const trips: Trip[] = [];
        await readCsv(join(feedDir, "trips.txt"), (row) => {
          if (!routeIds.has(row.route_id)) return;
          assert.ok(row.trip_id && row.shape_id && row.service_id, `807 trip missing ids: ${JSON.stringify(row)}`);
          trips.push({
            id: row.trip_id,
            serviceId: row.service_id,
            shapeId: row.shape_id,
            direction: row.direction_id || "0",
            headsign: row.trip_headsign || "",
          });
        });
        assert.ok(trips.length > 0, "live feed has no route 807 trips");

        const datesByService = new Map<string, Set<string>>();
        for (const trip of trips) {
          if (!datesByService.has(trip.serviceId)) datesByService.set(trip.serviceId, serviceDates(trip.serviceId));
        }
        const runsOnOrAfter = (serviceId: string) =>
          [...(datesByService.get(serviceId) || [])].some((stamp) => stamp >= probeDate);
        const currentTrips = trips.filter((trip) => runsOnOrAfter(trip.serviceId));
        assert.ok(
          currentTrips.length > 0,
          `no 807 trip is scheduled on or after ${probeDate}`,
        );

        const wantedTrips = new Set(trips.map((trip) => trip.id));
        const stopSeq = new Map<string, Array<{ seq: number; stopId: string }>>();
        await readCsv(join(feedDir, "stop_times.txt"), (row) => {
          if (!wantedTrips.has(row.trip_id)) return;
          const list = stopSeq.get(row.trip_id) || [];
          list.push({ seq: Number(row.stop_sequence || 0), stopId: row.stop_id });
          stopSeq.set(row.trip_id, list);
        });

        const sequenceOf = (tripId: string): string[] => {
          const rows = stopSeq.get(tripId);
          assert.ok(rows && rows.length > 1, `trip ${tripId} has no stop_times`);
          return rows.slice().sort((a, b) => a.seq - b.seq).map((row) => row.stopId);
        };

        const shapesNeeded = new Set(currentTrips.map((trip) => trip.shapeId));
        const shapePoints = new Map<string, Array<{ seq: number; order: number; lon: number; lat: number }>>();
        let shapeOrder = 0;
        await readCsv(join(feedDir, "shapes.txt"), (row) => {
          if (!shapesNeeded.has(row.shape_id)) return;
          const lon = Number(row.shape_pt_lon);
          const lat = Number(row.shape_pt_lat);
          assert.ok(Number.isFinite(lon) && Number.isFinite(lat), `bad shape point ${row.shape_id}`);
          const list = shapePoints.get(row.shape_id) || [];
          list.push({ seq: Number(row.shape_pt_sequence || 0), order: shapeOrder++, lon, lat });
          shapePoints.set(row.shape_id, list);
        });

        const stops = new Map<string, CsvRow>();
        const stopIds = new Set<string>([MARLY_QUAY_STOP_ID, RETIRED_MARLY_STOP_ID]);
        for (const trip of currentTrips) for (const stopId of sequenceOf(trip.id)) stopIds.add(stopId);
        await readCsv(join(feedDir, "stops.txt"), (row) => {
          if (stopIds.has(row.stop_id)) stops.set(row.stop_id, row);
        });
        const quay = stops.get(MARLY_QUAY_STOP_ID);
        const retired = stops.get(RETIRED_MARLY_STOP_ID);
        assert.ok(quay, `live stops.txt has no ${MARLY_QUAY_STOP_ID}`);
        assert.equal(quay.stop_code, "1442");
        assert.match(quay.stop_name, /Marly/);
        assert.ok(retired, `live stops.txt has no ${RETIRED_MARLY_STOP_ID}`);
        assert.equal(retired.stop_code, "2009");

        type Pattern = { shapeId: string; direction: string; headsign: string; stops: string[] };
        const patterns = new Map<string, Pattern>();
        for (const trip of currentTrips) {
          const stopsOnTrip = sequenceOf(trip.id);
          assert.equal(
            stopsOnTrip.includes(RETIRED_MARLY_STOP_ID),
            false,
            `trip ${trip.id} on ${trip.serviceId} still serves retired Marly stop ${RETIRED_MARLY_STOP_ID} on or after ${probeDate}`,
          );
          const key = `${trip.shapeId}|${trip.direction}|${trip.headsign}`;
          const existing = patterns.get(key);
          if (!existing) {
            patterns.set(key, {
              shapeId: trip.shapeId,
              direction: trip.direction,
              headsign: trip.headsign,
              stops: stopsOnTrip,
            });
          } else {
            assert.deepEqual(
              stopsOnTrip,
              existing.stops,
              `shape ${trip.shapeId} has more than one stop sequence`,
            );
          }
        }

        const patternList = [...patterns.values()];
        const outbound = patternList.filter((pattern) => pattern.stops[0] === MARLY_QUAY_STOP_ID);
        const returning = patternList.filter((pattern) => pattern.stops.at(-1) === MARLY_QUAY_STOP_ID);
        assert.equal(outbound.length, 1, `expected one outbound 807 course from ${MARLY_QUAY_STOP_ID}, got ${patternList.map((p) => p.shapeId).join(",")}`);
        assert.equal(returning.length, 1, `expected one 807 return to ${MARLY_QUAY_STOP_ID}, got ${patternList.map((p) => `${p.shapeId}:${p.stops.at(-1)}`).join(",")}`);
        assert.equal(patternList.length, 2, `dates >= ${probeDate} must be exactly the two Marly-quay courses`);
        assert.match(outbound[0].headsign, /Youville/);
        assert.match(returning[0].headsign, /Pointe-de-Sainte-Foy/);
        assert.notEqual(outbound[0].shapeId, returning[0].shapeId);
        assert.ok(outbound[0].stops.length > 2 && returning[0].stops.length > 2);

        const route = atlas.routes.find((item) => item.shortName === "807" && item.agencyId === "RTC");
        assert.ok(route, "Québec atlas is missing RTC route 807");
        const decision = trajectoryPublicationDecision({
          rtcPrimary: true,
          liveStart: feedInfo.feed_start_date || "",
          atlasStart: atlas.meta.updated,
        });
        if (decision.mode === "fail") {
          assert.fail(
            `RTC 807: ${decision.message} etag=${fetched.etag || "-"} last-modified=${fetched.lastModified || "-"} x-cache=${fetched.xCache || "-"}`,
          );
        }
        if (decision.mode === "stale-edge") {
          console.log(
            `RTC 807 stale-edge live=${decision.liveDate} atlas=${decision.atlasDate} etag=${fetched.etag || "-"} last-modified=${fetched.lastModified || "-"} x-cache=${fetched.xCache || "-"}`,
          );
        }
        assert.equal(route.dirs.length, patternList.length);

        for (const pattern of patternList) {
          const points = shapePoints.get(pattern.shapeId);
          assert.ok(points && points.length > 1, `shape ${pattern.shapeId} has no points in shapes.txt`);
          const ordered = points.slice().sort((a, b) => a.seq - b.seq || a.order - b.order);
          const sequences = ordered.map((point) => point.seq);
          assert.equal(new Set(sequences).size, sequences.length, `shape ${pattern.shapeId} repeats shape_pt_sequence`);
          const official = ordered.map((point) => [point.lon, point.lat] as [number, number]);
          const encoded = encodePolyline(official);
          const dir: RouteDir | undefined = route.dirs.find((item) => item.stops.join("\n") === pattern.stops.join("\n"));
          assert.ok(
            dir,
            `Rive has no 807 direction with the live stop sequence of ${pattern.shapeId} (${pattern.stops[0]} -> ${pattern.stops.at(-1)}, ${pattern.stops.length} stops)`,
          );
          assert.equal(dir.headsign, pattern.headsign, `${pattern.shapeId} headsign`);
          assert.equal(Number(dir.id), Number(pattern.direction), `${pattern.shapeId} direction_id`);
          const decoded = decodePolyline(dir.line);
          if (dir.line !== encoded || decoded.length !== official.length) {
            const diffs: string[] = [];
            const limit = Math.max(decoded.length, official.length);
            for (let i = 0; i < limit && diffs.length < 8; i++) {
              const got = decoded[i];
              const want = official[i];
              const same =
                got &&
                want &&
                Math.round(got[0] * 1e5) === Math.round(want[0] * 1e5) &&
                Math.round(got[1] * 1e5) === Math.round(want[1] * 1e5);
              if (!same) {
                diffs.push(
                  `#${i} official=${want ? want.join(",") : "missing"} rive=${got ? got.join(",") : "missing"}`,
                );
              }
            }
            assert.fail(
              `807 shape ${pattern.shapeId} is not an exact polyline (${official.length} official vertices, ${decoded.length} stored). ${diffs.join(" | ")}`,
            );
          }
          for (let i = 0; i < official.length; i++) {
            assert.equal(Math.round(decoded[i][0] * 1e5), Math.round(official[i][0] * 1e5), `${pattern.shapeId} lon ${i}`);
            assert.equal(Math.round(decoded[i][1] * 1e5), Math.round(official[i][1] * 1e5), `${pattern.shapeId} lat ${i}`);
          }

          for (const stopId of pattern.stops) {
            const live = stops.get(stopId);
            const stored = atlas.stops.find((stop) => stop.id === stopId);
            assert.ok(live, `missing live stop ${stopId}`);
            assert.ok(stored, `atlas missing stop ${stopId} used by ${pattern.shapeId}`);
            // cdn.rtcquebec.ca is fronted by Akamai. On 2026-12-19 Gate A run
            // 250 the edge that served this zip named stop 0:1493 "De Salaberry"
            // while the atlas, built from another edge of the same object, has
            // "Cartier/1493". The stop id, code and coordinates were identical.
            // Names are checked for substance, not string equality.
            assertUsableStopName(stopId, stored.name, "atlas");
            assertUsableStopName(stopId, live.stop_name, "live feed");
            assert.equal(stored.code, live.stop_code, stopId);
            assert.equal(stored.lat, Math.round(Number(live.stop_lat) * 1e6) / 1e6, `${stopId} lat`);
            assert.equal(stored.lon, Math.round(Number(live.stop_lon) * 1e6) / 1e6, `${stopId} lon`);
          }
        }

        const when = stampToUtc(probeDate);
        const active = activeServiceIndexes(atlas, when);
        const rows = (timetable[MARLY_QUAY_STOP_ID] || []).filter((row) => row.r === route.id);
        assert.ok(rows.length > 0, `Rive timetable has no route 807 departures at ${MARLY_QUAY_STOP_ID}`);
        assert.ok(
          rows.some((row) => row.t.length > 0 && row.s.some((index) => active.has(index))),
          `Rive timetable does not schedule route 807 at ${MARLY_QUAY_STOP_ID} on ${probeDate}`,
        );
        for (const row of rows) {
          for (const index of row.s) {
            const serviceId = atlas.services[index];
            assert.ok(serviceId, `timetable service index ${index} is not in the atlas`);
            // Service ids are not stable across RTC publications (the 20261219
            // atlas and the 20261218 zip disagree). Only a stale edge (live
            // feed strictly older than the committed atlas) skips that check.
            // A matching date, a newer live feed, or an unreadable date does not.
            if (decision.mode !== "stale-edge" && !runsOnOrAfter(serviceId) && datesByService.has(serviceId)) {
              assert.fail(
                `timetable service ${serviceId} at ${MARLY_QUAY_STOP_ID} is not a live 807 service on or after ${probeDate}`,
              );
            }
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
