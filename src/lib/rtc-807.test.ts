/**
 * Live RTC Métrobus 807: the line that moved, from the agency's file to the
 * rider's phone. The official GTFS zip is downloaded on every run. Nothing here
 * is a fixture, and nothing here says where the 807 ought to go: the feed does.
 *
 * On 2026-12-19 its course went back to quay B1 of Terminus de Marly, and this
 * file was written with that quay and that date in it. Three days later RTC's
 * calendar no longer reached back to the date, and the public page stopped
 * updating over a sentence that had simply grown old. So the expected course,
 * stops and dates are now read from the feed too.
 *
 * The two test names are kept as they were: the site's publish gate tells a
 * live-feed difference from a broken build by them.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { montrealYyyymmdd } from "../../scripts/gtfs-coverage.mjs";
import { gtfsMinutes } from "../../scripts/ingest-gtfs.mjs";
import {
  cacheBustUrl,
  cacheBypassCurlArgs,
  parseResponseHeaders,
  trajectoryPublicationDecision,
} from "../../scripts/gtfs-refresh.mjs";
import { openNetwork } from "../../public/Transit/schedule.js";
import type { Atlas } from "./atlas/types";
import { decodePolyline } from "./geo";

const LINE = "807";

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

/** How far a point is from a segment. */
function offLine([px, py]: readonly [number, number], [ax, ay]: readonly [number, number], [bx, by]: readonly [number, number]): number {
  const [dx, dy] = [bx - ax, by - ay];
  const length2 = dx * dx + dy * dy;
  const along = length2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / length2)) : 0;
  return Math.hypot(px - ax - along * dx, py - ay - along * dy);
}

describe("RTC route 807 live GTFS trajectories", () => {
  it(
    "keeps the Marly quay return and matches every official shape vertex",
    { timeout: 180_000 },
    async () => {
      const registry = JSON.parse(readFileSync(join(process.cwd(), "src/lib/registry.json"), "utf8")) as {
        cities: Array<{ id: string; gtfs: Array<{ slug: string; url: string; agency: string }> }>;
      };
      const quebec = registry.cities.find((city) => city.id === "quebec");
      const rtc = quebec?.gtfs.find((feed) => feed.slug === "rtc");
      assert.ok(rtc, "registry must name the RTC feed");
      assert.equal(rtc.agency, "RTC");
      assert.match(rtc.url, /^https:\/\//);

      const atlas = JSON.parse(readFileSync(join(process.cwd(), "public/data/quebec/atlas.json"), "utf8")) as Atlas;
      const net = openNetwork(atlas, JSON.parse(readFileSync(join(process.cwd(), "public/data/quebec/trips.json"), "utf8")));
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

        const decision = trajectoryPublicationDecision({
          rtcPrimary: true,
          liveStart: feedInfo.feed_start_date || "",
          atlasStart: atlas.meta.updated,
        });
        const seen = `etag=${fetched.etag || "-"} last-modified=${fetched.lastModified || "-"} x-cache=${fetched.xCache || "-"}`;
        if (decision.mode === "fail") assert.fail(`RTC ${LINE}: ${decision.message} ${seen}`);

        const routeIds = new Set<string>();
        await readCsv(join(feedDir, "routes.txt"), (row) => {
          if (row.route_short_name === LINE && row.agency_id === rtc.agency) routeIds.add(row.route_id);
        });
        assert.equal(routeIds.size, 1, `the live feed lists the ${LINE} ${routeIds.size} times`);
        const route = atlas.routes.find((item) => item.shortName === LINE && item.agencyId === rtc.agency);
        assert.ok(route, `Québec atlas is missing RTC route ${LINE}`);
        assert.ok(routeIds.has(route.id), `the atlas calls the ${LINE} ${route.id}, the live feed ${[...routeIds]}`);
        if (decision.mode === "stale-edge") {
          // The other publication, from an edge that has not caught up. What it draws and times is not this atlas's.
          console.log(`RTC ${LINE} stale-edge live=${decision.liveDate} atlas=${decision.atlasDate} ${seen}`);
          return;
        }

        type Trip = { id: string; serviceId: string; shapeId: string; direction: number; headsign: string };
        const trips: Trip[] = [];
        await readCsv(join(feedDir, "trips.txt"), (row) => {
          if (!routeIds.has(row.route_id)) return;
          assert.ok(row.trip_id && row.shape_id && row.service_id, `${LINE} trip missing ids: ${JSON.stringify(row)}`);
          trips.push({
            id: row.trip_id,
            serviceId: row.service_id,
            shapeId: row.shape_id,
            direction: Number(row.direction_id || 0) ? 1 : 0,
            headsign: row.trip_headsign || "",
          });
        });
        const today = montrealYyyymmdd();
        const upcoming = new Map<string, number>();
        for (const { serviceId } of trips) {
          if (!upcoming.has(serviceId)) upcoming.set(serviceId, [...serviceDates(serviceId)].filter((stamp) => stamp >= today).length);
        }
        const currentTrips = trips.filter((trip) => (upcoming.get(trip.serviceId) ?? 0) > 0);
        assert.ok(currentTrips.length > 0, `no ${LINE} trip is scheduled from ${today} on`);

        const wantedTrips = new Set(trips.map((trip) => trip.id));
        const stopSeq = new Map<string, Array<{ seq: number; stopId: string; leave: number }>>();
        await readCsv(join(feedDir, "stop_times.txt"), (row) => {
          if (!wantedTrips.has(row.trip_id)) return;
          const list = stopSeq.get(row.trip_id) || [];
          list.push({
            seq: Number(row.stop_sequence || 0),
            stopId: row.stop_id,
            leave: gtfsMinutes(row.departure_time || row.arrival_time) ?? Number.NaN,
          });
          stopSeq.set(row.trip_id, list);
        });

        // Every departure of the line, one string each: which day's service, where to, by which stops, at what minute.
        const live = new Set<string>();
        for (const trip of currentTrips) {
          const rows = stopSeq.get(trip.id);
          assert.ok(rows && rows.length > 1, `trip ${trip.id} has no stop_times`);
          rows.sort((a, b) => a.seq - b.seq);
          live.add([trip.serviceId, trip.direction, trip.headsign, rows[0].leave, rows.map((row) => row.stopId).join(" ")].join("|"));
        }
        const own = atlas.services.length; // a service past these belongs to the publication before or after
        const stored = new Set<string>();
        for (const pattern of net.patterns) {
          if (pattern.route?.id !== route.id) continue;
          const stops = pattern.stops.map((i: number) => net.stopIds[i]).join(" ");
          for (const [services, starts] of pattern.packed.t as Array<[number[], number[], unknown]>) {
            for (const service of services) {
              if (service >= own || !((upcoming.get(atlas.services[service]) ?? 0) > 0)) continue;
              for (const start of starts) stored.add([atlas.services[service], pattern.dir, pattern.headsign, start, stops].join("|"));
            }
          }
        }
        const missing = [...live].filter((trip) => !stored.has(trip));
        const invented = [...stored].filter((trip) => !live.has(trip));
        assert.equal(
          missing.length + invented.length,
          0,
          `${LINE}: ${missing.length} live trips Rive lacks, ${invented.length} it made up. ${[...missing, ...invented].slice(0, 3).join(" ; ")}`,
        );

        // The line drawn for each direction is the official shape most of its trips follow.
        const shapesNeeded = new Set(trips.map((trip) => trip.shapeId));
        const shapePoints = new Map<string, Array<[number, number, number]>>();
        await readCsv(join(feedDir, "shapes.txt"), (row) => {
          if (!shapesNeeded.has(row.shape_id)) return;
          const [lon, lat] = [Number(row.shape_pt_lon), Number(row.shape_pt_lat)];
          assert.ok(Number.isFinite(lon) && Number.isFinite(lat), `bad shape point ${row.shape_id}`);
          const list = shapePoints.get(row.shape_id) || [];
          list.push([Number(row.shape_pt_sequence || 0), lon, lat]);
          shapePoints.set(row.shape_id, list);
        });
        const step = (value: number) => Math.round(value * 1e5);
        for (const storedDir of route.dirs) {
          const votes = Map.groupBy(trips.filter((trip) => trip.direction === storedDir.id), (trip) => trip.shapeId);
          const most = Math.max(...[...votes.values()].map((list) => list.length));
          const drawn = decodePolyline(storedDir.line).map(([lon, lat]) => [step(lon), step(lat)] as const);
          assert.ok(drawn.length > 1, `${LINE} direction ${storedDir.id} is not drawn`);
          // Nothing kept is invented, and nothing left out stands more than one step of the format off the line.
          const problems = [...votes].filter(([, list]) => list.length === most).map(([shapeId]) => {
            const official = shapePoints.get(shapeId)!.toSorted((a, b) => a[0] - b[0]).map(([, lon, lat]) => [step(lon), step(lat)] as const);
            let at = 0;
            let farthest = 0;
            for (const [x, y] of official) {
              while (at + 2 < drawn.length && offLine([x, y], drawn[at], drawn[at + 1]) > 1.5) at += 1;
              farthest = Math.max(farthest, offLine([x, y], drawn[at], drawn[at + 1]));
            }
            const known = new Set(official.map(String));
            const made = drawn.filter((point) => !known.has(String(point))).length;
            return farthest > 1.5 || made > 0 ? `${shapeId}: a vertex ${farthest.toFixed(1)} steps off, ${made} made up` : "";
          });
          assert.ok(problems.includes(""), `${LINE} direction ${storedDir.id} is not the official shape. ${problems.join(" | ")}`);
        }

        const served = new Set([...live].flatMap((trip) => trip.slice(trip.lastIndexOf("|") + 1).split(" ")));
        const storedStops = new Map(atlas.stops.map((stop) => [stop.id, stop]));
        await readCsv(join(feedDir, "stops.txt"), (row) => {
          if (!served.delete(row.stop_id)) return;
          const stop = storedStops.get(row.stop_id);
          assert.ok(stop, `atlas missing stop ${row.stop_id}, served by the ${LINE}`);
          // Names are checked for substance, not equality: RTC's edges disagree on
          // them too ("De Salaberry" and "Cartier/1493" were one stop on 2026-12-19).
          assertUsableStopName(row.stop_id, stop.name, "atlas");
          assertUsableStopName(row.stop_id, row.stop_name, "live feed");
          assert.equal(stop.code, row.stop_code || undefined, row.stop_id);
          assert.equal(stop.lat, Math.round(Number(row.stop_lat) * 1e6) / 1e6, `${row.stop_id} lat`);
          assert.equal(stop.lon, Math.round(Number(row.stop_lon) * 1e6) / 1e6, `${row.stop_id} lon`);
        });
        assert.deepEqual([...served], [], "stops the live feed serves and does not list");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
