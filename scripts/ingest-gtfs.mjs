#!/usr/bin/env node
/**
 * Build a compact linked atlas from official GTFS.
 * Québec = RTC + STLévis. Montréal = STM + STL Laval + RTL Longueuil.
 * Sherbrooke = STS. Trois-Rivières = STTR.
 *
 * Secondary feeds prefix every GTFS id so route 11 (RTC) and route 11
 * (STLévis) never collide. Primary feed ids stay unprefixed.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import {
  loadCatalogFromFile,
  parseIngestArgs,
  regionsFromCatalog,
  selectRegions,
} from "./gtfs-catalog.mjs";
import {
  assertCoverageIncludesToday,
  coveredThrough,
  endingFeeds,
  feedCoverageEnd,
  montrealYyyymmdd,
  publicationInForce,
} from "./gtfs-coverage.mjs";
import { MAX_CSV_BYTES, readCsvStream, readCsvSync } from "./gtfs-csv.mjs";
import { collapseLoneBusStations } from "./gtfs-stations.mjs";
import {
  StopTimes,
  buildPatterns,
  carriedOver,
  fillBlankTimes,
  packTrips,
  serviceDates,
  stampOf,
  utcDay as dayOf,
} from "./gtfs-trips.mjs";
import {
  EXIT_FAILED,
  StalePublicationError,
  buildIndexPayload,
  curlArgs,
  describeRefreshFailure,
  describeStaleEdgeSkip,
  formatAge,
  parseResponseHeaders,
  refreshFailureMessage,
  rtcAkamaiUrl,
  rtcDownloadDisposition,
  settleRefreshRun,
  staleFeedRecord,
  summaryMarkdown,
} from "./gtfs-refresh.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = join(ROOT, ".cache", "gtfs");
const OUT = join(ROOT, "public", "data");
const MAX_ZIP_BYTES = 128 * 1024 * 1024;
const MAX_UNZIPPED_BYTES = 1_024 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 2_000;
export const MAX_SHAPE_POINTS_PER_LINE = 10_000;
const REGISTRY_PATH = join(ROOT, "src", "lib", "registry.json");

function prefixed(prefix, id) {
  if (!id) return id;
  if (!prefix) return id;
  return `${prefix}${id}`;
}

function toMinutes(t) {
  return gtfsMinutes(t);
}

function hexColor(value, fallback) {
  const clean = (value || "").replace(/[#\s]/g, "").toUpperCase();
  if (/^[0-9A-F]{6}$/.test(clean)) return `#${clean}`;
  return fallback;
}

/**
 * RTC Métrobus 807 must keep every official shape vertex. The published
 * course returns to quay B1 (stop 0:1442, T. de Marly) from 2026-12-19, and
 * the 14 m thinner would drop that geometry below the live GTFS polyline.
 */
export function keepsExactGtfsShape(feedSlug, shortName) {
  return feedSlug === "rtc" && shortName === "807";
}

export function encodePolyline(coords, precision = 5) {
  const factor = 10 ** precision;
  let prevLat = 0;
  let prevLng = 0;
  let result = "";
  for (const [lng, lat] of coords) {
    const ilat = Math.round(lat * factor);
    const ilng = Math.round(lng * factor);
    result += encodeSigned(ilat - prevLat) + encodeSigned(ilng - prevLng);
    prevLat = ilat;
    prevLng = ilng;
  }
  return result;
}

function encodeSigned(value) {
  let v = value < 0 ? ~(value << 1) : value << 1;
  let out = "";
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>= 5;
  }
  out += String.fromCharCode(v + 63);
  return out;
}

function haversineMeters(a, b) {
  const R = 6371000;
  const dLat = ((b[1] - a[1]) * Math.PI) / 180;
  const dLng = ((b[0] - a[0]) * Math.PI) / 180;
  const la1 = (a[1] * Math.PI) / 180;
  const la2 = (b[1] * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

function simplifyLine(coords, minMeters = 14) {
  if (coords.length < 3) return coords;
  const out = [coords[0]];
  for (let i = 1; i < coords.length - 1; i++) {
    if (haversineMeters(out[out.length - 1], coords[i]) >= minMeters) {
      out.push(coords[i]);
    }
  }
  out.push(coords[coords.length - 1]);
  return out;
}

/**
 * Encode one official shape the way the atlas stores it.
 * `pointsInFileOrder` is `[sequence, lon, lat]` in shapes.txt order.
 * Exact routes keep every vertex. Every other route is capped at
 * MAX_SHAPE_POINTS_PER_LINE in file order, then thinned to 14 m.
 * The cap happens before sorting so a caller that already truncated
 * matches a caller that passes the raw list.
 */
export function encodeShapeTrajectory(pointsInFileOrder, exact) {
  const source = exact ? pointsInFileOrder : pointsInFileOrder.slice(0, MAX_SHAPE_POINTS_PER_LINE);
  const sorted = source.slice().sort((a, b) => a[0] - b[0]);
  const coords = sorted.map((point) => [point[1], point[2]]);
  return encodePolyline(exact ? coords : simplifyLine(coords));
}

/** GTFS departure/arrival clock time to whole minutes, seconds rounded half up. */
export function gtfsMinutes(t) {
  if (!t) return null;
  const parts = t.split(":");
  if (parts.length < 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  const s = Number(parts[2] || 0);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m + (s >= 30 ? 1 : 0);
}

/** The same clock time in seconds. */
function gtfsSeconds(t) {
  const parts = (t || "").split(":").map(Number);
  return parts.length === 3 && parts.every(Number.isFinite) ? parts[0] * 3600 + parts[1] * 60 + parts[2] : null;
}

function addressOf(feed, url) {
  // Fault injection for drills and tests: GTFS_FEED_URL_OVERRIDES="stm=https://…"
  // points a feed somewhere else without editing the registry. Logged loudly.
  const raw = process.env.GTFS_FEED_URL_OVERRIDES || "";
  for (const pair of raw.split(",")) {
    const eq = pair.indexOf("=");
    if (eq > 0 && pair.slice(0, eq).trim() === feed.slug) {
      const other = pair.slice(eq + 1).trim();
      console.log(`  !! ${feed.slug}: URL overridden by GTFS_FEED_URL_OVERRIDES -> ${other}`);
      return other;
    }
  }
  return url;
}

function fetchedRecordPath(zipPath) {
  return `${zipPath}.fetched.json`;
}

function readFetchedRecord(zipPath) {
  try {
    const record = JSON.parse(readFileSync(fetchedRecordPath(zipPath), "utf8"));
    return record && typeof record === "object" ? record : {};
  } catch {
    return {}; // no record: an archive from before records existed
  }
}

/** When the archive at zipPath was last fetched successfully. */
function readFetchedAt(zipPath) {
  const { fetchedAt } = readFetchedRecord(zipPath);
  if (typeof fetchedAt === "string" && Number.isFinite(Date.parse(fetchedAt))) return fetchedAt;
  // Conservative: an archive's mtime is never later than its fetch.
  return statSync(zipPath).mtime.toISOString();
}

/** An archive kept under another name is still this publication's if it came from the same address. */
function adoptKeptArchive(publication, zipPath) {
  if (existsSync(zipPath)) return;
  for (const name of readdirSync(CACHE)) {
    const kept = join(CACHE, name);
    if (!name.endsWith(".zip") || readFetchedRecord(kept).url !== publication.url) continue;
    renameSync(fetchedRecordPath(kept), fetchedRecordPath(zipPath));
    renameSync(kept, zipPath);
    return;
  }
}

/** Validate an archive and extract it to dir, replacing dir only on success. */
function extractArchive(zipPath, dir, slug) {
  if (statSync(zipPath).size > MAX_ZIP_BYTES) throw new Error(`GTFS archive too large: ${zipPath}`);
  validateZipArchive(zipPath);
  const tempDir = join(CACHE, `${slug}.tmp-${process.pid}-${Date.now()}`);
  rmSync(tempDir, { recursive: true, force: true });
  mkdirSync(tempDir, { recursive: true });
  try {
    // The sizes in a zip's listing are only what it says of itself. The shell's
    // own file limit (in blocks of 512 bytes) holds whatever comes out to it.
    execFileSync(
      "sh",
      ["-c", 'ulimit -f "$1" && exec unzip -q -n "$2" -d "$3"', "sh", String(MAX_CSV_BYTES / 512), zipPath, tempDir],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    assertSafeExtractedDir(tempDir);
    assertHasRows(tempDir, slug);
    rmSync(dir, { recursive: true, force: true });
    renameSync(tempDir, dir);
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Refuse a feed that parses and says nothing. An agency's export that broke
 * halfway leaves a stop_times.txt with one line of headers in it, and a city
 * built from that is a map without a single bus.
 */
function assertHasRows(dir, slug) {
  const rows = (name) => {
    const path = join(dir, name);
    if (!existsSync(path)) return false;
    const fd = openSync(path, "r");
    try {
      const head = Buffer.alloc(64 * 1024);
      const text = head.toString("utf8", 0, readSync(fd, head, 0, head.length, 0));
      return text.split(/\r?\n/).filter((line) => line.trim() !== "").length > 1;
    } finally {
      closeSync(fd);
    }
  };
  for (const name of ["routes.txt", "trips.txt", "stops.txt", "stop_times.txt"]) {
    if (!rows(name)) throw new Error(`GTFS archive has no rows in ${name}: ${slug}`);
  }
  if (!rows("calendar.txt") && !rows("calendar_dates.txt")) {
    throw new Error(`GTFS archive has no rows in calendar.txt or calendar_dates.txt: ${slug}`);
  }
}

/** feed_info.feed_start_date for an extracted archive, or "" when absent. */
function readFeedStartDate(dir) {
  const start = readCsvSync(join(dir, "feed_info.txt")).rows[0]?.feed_start_date || "";
  return /^\d{8}$/.test(start) ? start : "";
}

/** First and last date an extracted archive's calendars name, as the atlas dates it. */
function readPublicationDates(dir) {
  const calendar = readCsvSync(join(dir, "calendar.txt")).rows;
  const dates = readCsvSync(join(dir, "calendar_dates.txt")).rows.map((row) => row.date);
  const starts = [...calendar.map((row) => row.start_date), ...dates].filter((stamp) => /^\d{8}$/.test(stamp)).sort();
  return { start: readFeedStartDate(dir) || starts[0] || "" };
}

/**
 * Swap `staging` into `dir` without a window where both copies are gone.
 * A failed rename puts the previous extract back.
 */
function replaceExtractedFeed(staging, dir) {
  const backup = `${dir}.bak-${process.pid}`;
  rmSync(backup, { recursive: true, force: true });
  if (existsSync(dir)) renameSync(dir, backup);
  try {
    renameSync(staging, dir);
  } catch (error) {
    if (!existsSync(dir) && existsSync(backup)) renameSync(backup, dir);
    throw error;
  }
  rmSync(backup, { recursive: true, force: true });
}

/**
 * Download to a side file and promote it over the last good archive only after
 * it has been validated and the publication is not a downgrade. A failed,
 * corrupt, or older download never replaces the zip the fallback depends on.
 *
 * RTC's Akamai CDN serves more than one publication at once: an edge can hold a
 * zip older than the one already committed, or yesterday's while its neighbour
 * has today's. Cache-bust headers and a query token are sent, the zip is dated
 * in a staging directory before anything committed is touched, and the newest
 * of the attempts wins:
 *
 *   live > committed     — adopt
 *   live = committed     — ask again: another edge may hold a newer one
 *   live < committed     — retry, then StalePublicationError (not a failure),
 *                          unless the server says this copy was put up later:
 *                          an agency may withdraw a publication
 *   live date unreadable — retry, then a real error (do not adopt, do not
 *                          pretend it was a stale edge)
 *   no committed date    — adopt after validation
 */
function fetchFresh(feed, publication, zipPath, dir, committed = {}) {
  const committedStart = committed.start || "";
  const url = addressOf(feed, publication.url);
  const bust = rtcAkamaiUrl(url);
  const attempts = bust ? 3 : 1;
  const held = { part: `${zipPath}.held`, staging: `${dir}.held-${process.pid}`, start: "", headers: null };
  let lastError;
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const part = `${zipPath}.part`;
      const headerPath = `${part}.headers`;
      const staging = `${dir}.incoming-${process.pid}-${attempt}`;
      rmSync(part, { force: true });
      rmSync(headerPath, { force: true });
      rmSync(staging, { recursive: true, force: true });
      try {
        const token = `${Date.now().toString(36)}${attempt}`;
        console.log(`Downloading ${feed.slug}…${bust ? ` (cache-bust ${attempt}/${attempts})` : ""}`);
        execFileSync(
          "curl",
          curlArgs(url, part, MAX_ZIP_BYTES, bust ? { cacheBust: true, bustToken: token, headerPath } : {}),
          { stdio: "inherit" },
        );
        let headers = { etag: "", lastModified: "", xCache: "" };
        if (existsSync(headerPath)) headers = parseResponseHeaders(readFileSync(headerPath, "utf8"));
        try {
          extractArchive(part, staging, feed.slug);
        } catch (error) {
          throw new Error(`downloaded archive rejected: ${refreshFailureMessage(error, ROOT)}`);
        }
        const start = readFeedStartDate(staging);
        console.log(
          `  ${feed.slug}: feed_start_date=${start || "unknown"} etag=${headers.etag || "-"} last-modified=${headers.lastModified || "-"} x-cache=${headers.xCache || "-"}`,
        );
        // Date the staging extract before promoting it over the last good zip.
        const disposition = bust ? rtcDownloadDisposition(start, committedStart) : { action: "adopt" };
        if (disposition.action === "skip-stale-edge" && !publishedLater(headers.lastModified, committed.modified)) {
          lastError = new StalePublicationError(disposition.liveDate, disposition.committedDate);
          console.log(`  !! ${feed.slug}: ${lastError.message}${attempt < attempts ? "; retrying" : ""}`);
          continue;
        }
        if (disposition.action === "fail") throw new Error(disposition.message);
        if (bust && start && start === committedStart && attempt < attempts) {
          if (!held.headers) {
            renameSync(part, held.part);
            renameSync(staging, held.staging);
            Object.assign(held, { start, headers });
          }
          console.log(`  ${feed.slug}: same publication as the committed atlas; asking another edge`);
          continue;
        }
        return promote(part, staging, start, headers);
      } catch (error) {
        lastError = error;
        const retry = bust && attempt < attempts && !(error instanceof StalePublicationError);
        console.log(`  !! ${feed.slug}: ${refreshFailureMessage(error, ROOT)}${retry ? "; retrying" : ""}`);
        if (!retry && !held.headers) throw error;
      } finally {
        rmSync(part, { force: true });
        rmSync(headerPath, { force: true });
        rmSync(staging, { recursive: true, force: true });
      }
    }
    if (held.headers) return promote(held.part, held.staging, held.start, held.headers);
    throw lastError ?? new Error(`download failed: ${feed.slug}`);
  } finally {
    rmSync(held.part, { force: true });
    rmSync(held.staging, { recursive: true, force: true });
  }

  function promote(part, staging, start, headers) {
    replaceExtractedFeed(staging, dir);
    renameSync(part, zipPath);
    const fetchedAt = new Date().toISOString();
    writeFileSync(
      fetchedRecordPath(zipPath),
      `${JSON.stringify({ url: publication.url, fetchedAt, feedStart: start, etag: headers.etag, lastModified: headers.lastModified })}\n`,
    );
    return fetchedAt;
  }
}

/**
 * Get usable data for one publication of a feed. Never throws: the outcome says
 * what happened. Returns { dir, status, fetchedAt, message } — see
 * scripts/gtfs-refresh.mjs. `committed` is what the atlas on disk was built from.
 */
function acquireFeed(feed, publication, force, committed = {}) {
  mkdirSync(CACHE, { recursive: true });
  const zipPath = join(CACHE, publication.zip);
  const dir = zipPath.replace(/\.zip$/, "");
  adoptKeptArchive(publication, zipPath);

  if (!force && existsSync(zipPath)) {
    try {
      if (existsSync(join(dir, "routes.txt"))) assertSafeExtractedDir(dir);
      else extractArchive(zipPath, dir, feed.slug);
      return { dir, status: "cached", fetchedAt: readFetchedAt(zipPath) };
    } catch (error) {
      return { dir, status: "failed", message: refreshFailureMessage(error, ROOT) };
    }
  }

  if (force) console.log(`Refreshing ${feed.slug} from official zip…`);
  let fetchError;
  try {
    return { dir, status: "fresh", fetchedAt: fetchFresh(feed, publication, zipPath, dir, committed) };
  } catch (error) {
    fetchError = error;
  }

  const message = refreshFailureMessage(fetchError, ROOT);
  const stale = fetchError instanceof StalePublicationError;
  const kept = keptArchive(feed, zipPath, dir, committed.start || "");
  // A proven older CDN edge is not a failure. The archive the atlas was built
  // from is still right, so the city's other agencies can go on refreshing
  // beside it. Without that archive the atlas and everything else stay put.
  if (stale) {
    console.log(
      `  .. ${feed.slug}: stale CDN edge skipped (not a failure): live ${fetchError.liveDate} < committed ${fetchError.committedDate}. Keeping the newer atlas; no downgrade.`,
    );
    return {
      dir: kept.usable ? dir : undefined,
      status: "stale-edge",
      message,
      liveDate: fetchError.liveDate,
      committedDate: fetchError.committedDate,
    };
  }
  if (!kept.usable) {
    console.error(`  !! ${feed.slug}: ${message}; ${kept.reason}`);
    return { dir: undefined, status: "failed", message: `${message}; ${kept.reason}` };
  }
  const fetchedAt = readFetchedAt(zipPath);
  console.error(
    `  !! ${feed.slug}: ${message} — FALLING BACK to last good archive fetched ${fetchedAt} (${formatAge(fetchedAt)} old). ` +
      "This feed's schedules may be out of date.",
  );
  return { dir, status: "fallback", fetchedAt, message };
}

/** Whether the server put this copy up after the one the atlas was built from. */
function publishedLater(lastModified, committedModified) {
  const live = Date.parse(lastModified || "");
  const known = Date.parse(committedModified || "");
  return Number.isFinite(live) && Number.isFinite(known) && live > known;
}

/** The last good archive, unless it is missing, broken, or older than the atlas it would replace. */
function keptArchive(feed, zipPath, dir, committedStart) {
  if (!existsSync(zipPath)) return { usable: false, reason: "there is no last good archive to fall back to" };
  try {
    extractArchive(zipPath, dir, feed.slug);
  } catch (error) {
    return { usable: false, reason: `last good archive unusable: ${refreshFailureMessage(error, ROOT)}` };
  }
  const { start } = readPublicationDates(dir);
  if (committedStart && start < committedStart) {
    return { usable: false, reason: `last good archive starts ${start || "nowhere"}, before the committed atlas (${committedStart})` };
  }
  return { usable: true };
}

function validateZipArchive(zipPath) {
  const names = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" })
    .split(/\r?\n/)
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length > MAX_EXTRACTED_FILES) throw new Error(`GTFS archive has too many entries: ${zipPath}`);
  if (new Set(names).size !== names.length) throw new Error(`GTFS archive names a file twice: ${zipPath}`);
  for (const name of names) {
    if (name.endsWith("/")) continue;
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error(`Unsafe GTFS archive entry: ${name}`);
  }
  const listing = execFileSync("unzip", ["-l", zipPath], { encoding: "utf8" });
  let total = 0;
  for (const line of listing.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.+)$/);
    if (!match) continue;
    total += Number(match[1]);
    if (total > MAX_UNZIPPED_BYTES) throw new Error(`GTFS archive expands too far: ${zipPath}`);
  }
}

function assertSafeExtractedDir(root) {
  const base = resolve(root);
  let files = 0;
  let bytes = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = relative(base, resolve(path));
      if (!rel || rel.startsWith("..") || resolve(base, rel) !== resolve(path)) {
        throw new Error(`Unsafe extracted path: ${path}`);
      }
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || stat.isBlockDevice() || stat.isCharacterDevice() || stat.isSocket()) {
        throw new Error(`Unsafe extracted entry type: ${path}`);
      }
      if (stat.isDirectory()) {
        walk(path);
        continue;
      }
      if (!stat.isFile()) throw new Error(`Unsupported extracted entry: ${path}`);
      files += 1;
      bytes += stat.size;
      if (files > MAX_EXTRACTED_FILES || bytes > MAX_UNZIPPED_BYTES) {
        throw new Error(`Extracted GTFS data exceeds limits: ${root}`);
      }
    }
  };
  walk(base);
}

function pickHeadsign(counts) {
  let best = "";
  let n = -1;
  for (const [name, c] of counts) {
    if (c > n) {
      best = name;
      n = c;
    }
  }
  return best;
}

/** A latitude or longitude, or null. A blank one is unknown, not zero: 0,0 is in the Gulf of Guinea. */
function coordinate(value, limit) {
  const n = value === "" || value == null ? NaN : Number(value);
  return Number.isFinite(n) && Math.abs(n) <= limit && n !== 0 ? n : null;
}

async function ingestFeed(region, feed, url, dir) {
  const p = (id) => prefixed(feed.prefix, id);
  console.log(`\nIngest ${region.name} / ${feed.agencyHint} (${feed.slug})`);

  const agencyRows = readCsvSync(join(dir, "agency.txt")).rows;
  const feedInfo = readCsvSync(join(dir, "feed_info.txt")).rows[0] || {};
  const agency = agencyRows[0] || {};
  const routeRows = readCsvSync(join(dir, "routes.txt")).rows;
  const tripRows = readCsvSync(join(dir, "trips.txt")).rows;
  const stopRows = readCsvSync(join(dir, "stops.txt")).rows;
  const calendarRows = readCsvSync(join(dir, "calendar.txt")).rows;
  const exceptionRows = readCsvSync(join(dir, "calendar_dates.txt")).rows;
  const transferRows = readCsvSync(join(dir, "transfers.txt")).rows;
  const frequencyRows = readCsvSync(join(dir, "frequencies.txt")).rows;

  const routes = [];
  const routeById = new Map();
  for (const row of routeRows) {
    const route = {
      id: p(row.route_id),
      shortName: row.route_short_name || row.route_id,
      longName: row.route_long_name || row.route_desc || "",
      type: Number(row.route_type || 3),
      color: hexColor(row.route_color, row.route_type === "1" ? "#00B300" : "#013888"),
      textColor: hexColor(row.route_text_color, "#FFFFFF"),
      agencyId: feed.agencyHint,
      agencyName: agency.agency_name || feed.agencyHint,
      dirs: [],
    };
    routes.push(route);
    routeById.set(route.id, route);
  }

  const trips = new Map();
  const tripList = [];
  const shapeVotes = new Map();
  const headsignVotes = new Map();
  for (const row of tripRows) {
    const routeId = p(row.route_id);
    if (!routeById.has(routeId)) continue;
    const dir = Number(row.direction_id || 0) ? 1 : 0;
    const shapeId = p(row.shape_id || "");
    const headsign = row.trip_headsign || "";
    const trip = { index: tripList.length, routeId, serviceId: p(row.service_id), headsign, dir, shapeId };
    trips.set(p(row.trip_id), trip);
    tripList.push(trip);
    const skey = `${routeId}|${dir}`;
    if (shapeId) {
      const votes = shapeVotes.get(skey) || new Map();
      votes.set(shapeId, (votes.get(shapeId) || 0) + 1);
      shapeVotes.set(skey, votes);
    }
    if (headsign) {
      const hv = headsignVotes.get(skey) || new Map();
      hv.set(headsign, (hv.get(headsign) || 0) + 1);
      headsignVotes.set(skey, hv);
    }
  }

  // A trip listed here runs every so many seconds; its stop_times only say how long it takes.
  for (const row of frequencyRows) {
    const trip = trips.get(p(row.trip_id));
    const startSec = gtfsSeconds(row.start_time);
    const endSec = gtfsSeconds(row.end_time);
    if (!trip || startSec == null || endSec == null) continue;
    (trip.frequencies ??= []).push({ startSec, endSec, headwaySec: Number(row.headway_secs) });
  }

  const wantedShapes = new Set();
  const exactShapes = new Set();
  const chosenShape = new Map();
  for (const [skey, votes] of shapeVotes) {
    let best = "";
    let n = -1;
    for (const [id, c] of votes) {
      if (c > n) {
        best = id;
        n = c;
      }
    }
    if (best) {
      chosenShape.set(skey, best);
      wantedShapes.add(best);
      const routeId = skey.slice(0, skey.lastIndexOf("|"));
      const route = routeById.get(routeId);
      if (route && keepsExactGtfsShape(feed.slug, route.shortName)) exactShapes.add(best);
    }
  }

  const shapePoints = new Map();
  await readCsvStream(join(dir, "shapes.txt"), (row) => {
    const shapeId = p(row.shape_id);
    if (!wantedShapes.has(shapeId)) return;
    const lat = coordinate(row.shape_pt_lat, 90);
    const lon = coordinate(row.shape_pt_lon, 180);
    if (lat === null || lon === null) return;
    const seq = Number(row.shape_pt_sequence || 0);
    const list = shapePoints.get(shapeId) || [];
    if (!exactShapes.has(shapeId) && list.length >= MAX_SHAPE_POINTS_PER_LINE) return;
    list.push([seq, lon, lat]);
    shapePoints.set(shapeId, list);
  });

  const shapeLine = new Map();
  for (const [id, pts] of shapePoints) {
    shapeLine.set(id, encodeShapeTrajectory(pts, exactShapes.has(id)));
  }

  const representativeTrip = new Map();
  for (const [tripId, trip] of trips) {
    const skey = `${trip.routeId}|${trip.dir}`;
    if (representativeTrip.has(skey)) continue;
    if (chosenShape.get(skey) && trip.shapeId !== chosenShape.get(skey)) continue;
    representativeTrip.set(skey, tripId);
  }

  const wantedTripStops = new Set(representativeTrip.values());
  const tripStopSeq = new Map();
  const timetableRaw = new Map();
  const stopRouteSet = new Map();
  const stopTimes = new StopTimes();
  const stopIds = [];
  const stopNumber = new Map();

  await readCsvStream(join(dir, "stop_times.txt"), (row) => {
    const trip = trips.get(p(row.trip_id));
    if (!trip) return;
    const stopId = p(row.stop_id);
    const dep = toMinutes(row.departure_time || row.arrival_time);
    const seq = Number(row.stop_sequence || 0);
    if (stopId) {
      let number = stopNumber.get(stopId);
      if (number === undefined) stopNumber.set(stopId, (number = stopIds.push(stopId) - 1));
      stopTimes.add(
        trip.index,
        number,
        seq,
        toMinutes(row.arrival_time),
        toMinutes(row.departure_time),
        row.pickup_type === "1",
        row.drop_off_type === "1",
      );
    }
    if (stopId && dep != null) {
      const key = `${trip.routeId}\t${trip.headsign}\t${trip.dir}`;
      let byStop = timetableRaw.get(stopId);
      if (!byStop) {
        byStop = new Map();
        timetableRaw.set(stopId, byStop);
      }
      let byKey = byStop.get(key);
      if (!byKey) {
        byKey = new Map();
        byStop.set(key, byKey);
      }
      let times = byKey.get(trip.serviceId);
      if (!times) {
        times = new Set();
        byKey.set(trip.serviceId, times);
      }
      times.add(dep);
      let routesForStop = stopRouteSet.get(stopId);
      if (!routesForStop) {
        routesForStop = new Set();
        stopRouteSet.set(stopId, routesForStop);
      }
      routesForStop.add(trip.routeId);
    }
    const tripId = p(row.trip_id);
    if (wantedTripStops.has(tripId)) {
      const arr = toMinutes(row.arrival_time || row.departure_time);
      const list = tripStopSeq.get(tripId) || [];
      list.push({ stopId, seq, min: arr ?? -1 });
      tripStopSeq.set(tripId, list);
    }
  });
  const { patterns, skipped } = buildPatterns({ trips: tripList, stopTimes, stopIds });
  const dates = serviceDates(
    calendarRows.map((row) => ({
      id: p(row.service_id),
      start: row.start_date,
      end: row.end_date,
      days: [row.monday, row.tuesday, row.wednesday, row.thursday, row.friday, row.saturday, row.sunday].map(Number),
    })),
    exceptionRows.map((row) => ({ id: p(row.service_id), date: row.date, type: Number(row.exception_type || 1) })),
  );
  const span = serviceSpan(patterns, dates);
  if (!span) throw new Error(`${feed.slug}: no trip runs on any date`);
  console.log(
    `  ${stopTimes.size.toLocaleString("en")} stop times in ${tripList.length.toLocaleString("en")} trips, ${patterns.length} patterns, ${span.start} to ${span.end}` +
      Object.entries(skipped).map(([why, n]) => (n > 0 ? `; ${n} ${why} trip(s) left out` : "")).join(""),
  );

  for (const route of routes) {
    for (const dir of [0, 1]) {
      const skey = `${route.id}|${dir}`;
      const tripId = representativeTrip.get(skey);
      const seq = (tripStopSeq.get(tripId) || []).slice().sort((a, b) => a.seq - b.seq);
      const mins = seq.map((s) => s.min);
      fillBlankTimes(mins, mins.slice());
      seq.forEach((s, i) => (s.min = Math.max(0, mins[i])));
      const hops = [];
      for (let i = 1; i < seq.length; i++) {
        hops.push(Math.max(0, seq[i].min - seq[i - 1].min));
      }
      if (!tripId && !chosenShape.has(skey)) continue;
      route.dirs.push({
        id: dir,
        headsign: pickHeadsign(headsignVotes.get(skey) || new Map()),
        line: shapeLine.get(chosenShape.get(skey)) || "",
        stops: seq.map((s) => s.stopId),
        hops,
      });
    }
  }

  const childrenOf = new Map();
  const stops = [];
  for (const row of stopRows) {
    const lat = coordinate(row.stop_lat, 90);
    const lon = coordinate(row.stop_lon, 180);
    if (lat === null || lon === null) continue;
    // Entrances, path nodes and boarding areas (2, 3, 4) are not places a bus stops at.
    const kind = Number(row.location_type || 0);
    if (kind !== 0 && kind !== 1) continue;
    const parent = p(row.parent_station) || undefined;
    if (parent) {
      const kids = childrenOf.get(parent) || [];
      kids.push(p(row.stop_id));
      childrenOf.set(parent, kids);
    }
    const ownRoutes = [...(stopRouteSet.get(p(row.stop_id)) || [])];
    stops.push({
      id: p(row.stop_id),
      code: row.stop_code || undefined,
      name: row.stop_name,
      lat: Math.round(lat * 1e6) / 1e6,
      lon: Math.round(lon * 1e6) / 1e6,
      parent,
      kind,
      wheel: Number(row.wheelchair_boarding || 0),
      agencyId: feed.agencyHint,
      routes: ownRoutes.sort(),
    });
  }

  for (const stop of stops) {
    if (stop.kind !== 1) continue;
    const kids = childrenOf.get(stop.id) || [];
    const union = new Set(stop.routes);
    for (const kid of kids) {
      for (const r of stopRouteSet.get(kid) || []) union.add(r);
    }
    stop.routes = [...union].sort();
    stop.children = kids;
  }

  const routeTypeById = new Map(routes.map((route) => [route.id, route.type]));
  const { stops: packedStops, collapsed } = collapseLoneBusStations(stops, routeTypeById);
  if (collapsed > 0) {
    console.log(`  ${feed.slug}: folded ${collapsed} single-stop bus stations into their stop`);
    stops.splice(0, stops.length, ...packedStops);
  }

  const serviceIds = [];
  const serviceIndex = new Map();
  function idxService(id) {
    if (serviceIndex.has(id)) return serviceIndex.get(id);
    const i = serviceIds.length;
    serviceIds.push(id);
    serviceIndex.set(id, i);
    return i;
  }

  const timetable = {};
  for (const [stopId, byKey] of timetableRaw) {
    const entries = [];
    for (const [key, byService] of byKey) {
      const [routeId, headsign, dirStr] = key.split("\t");
      const signature = new Map();
      for (const [serviceId, timeSet] of byService) {
        const times = [...timeSet].sort((a, b) => a - b);
        const sig = times.join(",");
        const bucket = signature.get(sig) || { times, services: [] };
        bucket.services.push(idxService(serviceId));
        signature.set(sig, bucket);
      }
      for (const bucket of signature.values()) {
        entries.push({
          r: routeId,
          h: headsign,
          d: Number(dirStr),
          s: bucket.services.sort((a, b) => a - b),
          t: bucket.times,
        });
      }
    }
    entries.sort((a, b) => a.r.localeCompare(b.r) || a.h.localeCompare(b.h) || a.d - b.d);
    timetable[stopId] = entries;
  }

  const calendar = calendarRows
    .filter((row) => row.service_id)
    .map((row) => ({
      id: p(row.service_id),
      days: [
        Number(row.monday || 0),
        Number(row.tuesday || 0),
        Number(row.wednesday || 0),
        Number(row.thursday || 0),
        Number(row.friday || 0),
        Number(row.saturday || 0),
        Number(row.sunday || 0),
      ],
      start: row.start_date,
      end: row.end_date,
    }));

  const exceptions = exceptionRows
    .filter((row) => row.service_id && row.date)
    .map((row) => ({
      id: p(row.service_id),
      date: row.date,
      type: Number(row.exception_type || 1),
    }));

  const transfers = transferRows
    .filter((row) => row.from_stop_id && row.to_stop_id)
    .map((row) => ({
      from: p(row.from_stop_id),
      to: p(row.to_stop_id),
      type: Number(row.transfer_type || 0),
      sec: Number(row.min_transfer_time || 0),
    }));

  const calendarStarts = calendar.map((row) => row.start).filter(Boolean).sort();
  const calendarEnds = calendar.map((row) => row.end).filter(Boolean).sort();
  const exceptionDates = exceptions.map((row) => row.date).filter(Boolean).sort();
  const derivedStart = [calendarStarts[0], exceptionDates[0]].filter(Boolean).sort()[0] || "";
  const derivedEnd = [calendarEnds.at(-1), exceptionDates.at(-1)].filter(Boolean).sort().at(-1) || "";

  const meta = {
    city: region.city,
    name: region.name,
    agencyId: feed.agencyHint,
    agencyName: agency.agency_name || feed.agencyHint,
    agencyUrl: agency.agency_url || feed.licenseUrl,
    timezone: agency.agency_timezone || "America/Montreal",
    lang: agency.agency_lang || "fr",
    phone: agency.agency_phone || "",
    updated: feedInfo.feed_start_date || derivedStart,
    start: feedInfo.feed_start_date || derivedStart,
    end: feedCoverageEnd(feedInfo.feed_end_date, derivedEnd),
    version: feedInfo.feed_version || "",
    attribution: feed.attribution,
    licenseUrl: feed.licenseUrl,
    sourceUrl: url,
    center: region.center,
    zoom: region.zoom,
    counts: {
      routes: routes.length,
      stops: stops.length,
      trips: trips.size,
      services: serviceIds.length,
      timetableStops: Object.keys(timetable).length,
    },
  };

  console.log(
    `  packed ${feed.slug}: ${routes.length} routes, ${stops.length} stops, ${serviceIds.length} services`,
  );
  return { meta, routes, stops, calendar, exceptions, transfers, services: serviceIds, timetable, patterns, dates, span };
}

/** First and last date on which a trip really runs. */
function serviceSpan(patterns, dates) {
  let start = Infinity;
  let end = -Infinity;
  for (const id of new Set(patterns.flatMap((pattern) => [...pattern.services.keys()]))) {
    for (const day of dates.get(id) ?? []) {
      start = Math.min(start, day);
      end = Math.max(end, day);
    }
  }
  return start <= end ? { start: stampOf(start), end: stampOf(end) } : null;
}

function mergePieces(region, pieces) {
  const routes = [];
  const stops = [];
  const calendar = [];
  const exceptions = [];
  const transfers = [];
  const services = [];
  const timetable = {};
  let serviceOffset = 0;

  for (const piece of pieces) {
    routes.push(...piece.routes);
    stops.push(...piece.stops);
    calendar.push(...piece.calendar);
    exceptions.push(...piece.exceptions);
    transfers.push(...piece.transfers);
    services.push(...piece.services);
    for (const [stopId, entries] of Object.entries(piece.timetable)) {
      const remapped = entries.map((entry) => ({
        ...entry,
        s: entry.s.map((idx) => idx + serviceOffset),
      }));
      if (timetable[stopId]) timetable[stopId].push(...remapped);
      else timetable[stopId] = remapped;
    }
    serviceOffset += piece.services.length;
  }

  const primary = pieces[0].meta;
  const lastEnd = pieces
    .map((piece) => piece.meta.end)
    .filter(Boolean)
    .sort()
    .at(-1) || primary.end;
  const firstStart = pieces
    .map((piece) => piece.meta.start)
    .filter(Boolean)
    .sort()[0] || primary.start;

  return {
    meta: {
      ...primary,
      city: region.city,
      name: region.name,
      center: region.center,
      zoom: region.zoom,
      start: firstStart,
      end: lastEnd,
      attribution: pieces.map((piece) => piece.meta.attribution).join(" "),
      agencies: pieces.map((piece) => ({
        id: piece.meta.agencyId,
        name: piece.meta.agencyName,
        url: piece.meta.agencyUrl,
        attribution: piece.meta.attribution,
        licenseUrl: piece.meta.licenseUrl,
        sourceUrl: piece.meta.sourceUrl,
        start: piece.meta.start,
        end: piece.meta.end,
        ...(piece.modified ? { modified: piece.modified } : {}),
      })),
      counts: {
        routes: routes.length,
        stops: stops.length,
        trips: pieces.reduce((n, piece) => n + piece.meta.counts.trips, 0),
        services: services.length,
        timetableStops: Object.keys(timetable).length,
      },
    },
    routes,
    stops,
    calendar,
    exceptions,
    transfers,
    services,
    timetable,
  };
}

/**
 * Stage one city file next to its destination, so the set can be swapped in
 * together. `timetable.json` is 26 MB for Montréal and `s[]` in it is a
 * positional index into `atlas.json`'s `services[]`: a run interrupted between
 * the two writes leaves a new atlas beside an old timetable, and every
 * departure then resolves against the wrong service. Nothing downstream can
 * see that -- the files parse, the counts look sane, and Gate B passes.
 */
function stageJson(path, data) {
  const json = JSON.stringify(data);
  writeFileSync(`${path}.tmp`, json);
  const mb = (Buffer.byteLength(json) / 1024 / 1024).toFixed(2);
  console.log(`  ${path.replace(ROOT + "/", "")}  ${mb} MB`);
  return path;
}

/** Promote every staged file at once. A rename within a directory is atomic. */
function commitStaged(paths) {
  for (const path of paths) renameSync(`${path}.tmp`, path);
}

/** Drop staged files after a failure, so a half-written set is never promoted. */
function discardStaged(paths) {
  for (const path of paths) rmSync(`${path}.tmp`, { force: true });
}

async function runCoverageAssert(merged) {
  assertCoverageIncludesToday(merged);
}

function readOnDiskMeta(cityDir) {
  const metaPath = join(cityDir, "meta.json");
  if (existsSync(metaPath)) {
    return JSON.parse(readFileSync(metaPath, "utf8"));
  }
  const atlasPath = join(cityDir, "atlas.json");
  if (existsSync(atlasPath)) {
    const atlas = JSON.parse(readFileSync(atlasPath, "utf8"));
    if (atlas && typeof atlas === "object" && atlas.meta) return atlas.meta;
  }
  return null;
}

function collectOnDiskMetas(outDir, regions) {
  const byCity = new Map();
  if (!existsSync(outDir)) return [];
  for (const entry of readdirSync(outDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const meta = readOnDiskMeta(join(outDir, entry.name));
      const city = typeof meta?.city === "string" ? meta.city : entry.name;
      if (meta && typeof meta === "object") byCity.set(city, meta);
    } catch {
      // skip unreadable city dirs
    }
  }
  const ordered = [];
  const seen = new Set();
  for (const region of regions) {
    const meta = byCity.get(region.city);
    if (meta) {
      ordered.push(meta);
      seen.add(region.city);
    }
  }
  for (const [city, meta] of byCity) {
    if (!seen.has(city)) ordered.push(meta);
  }
  return ordered;
}

function writeIndexFromDisk(outDir, regions, failures = []) {
  writeFileSync(
    join(outDir, "index.json"),
    JSON.stringify(buildIndexPayload(new Date().toISOString(), collectOnDiskMetas(outDir, regions), failures), null, 2),
  );
}

/**
 * What the files on disk were built from, agency by agency: the first day of its
 * publication, the last, and when RTC's server says it was put up. An atlas from
 * before agencies carried their own dates still has the primary's in `updated`.
 */
function readCommitted(cityDir, region) {
  const meta = readOnDiskMeta(cityDir);
  const agencies = new Map((meta?.agencies ?? []).map((row) => [row.id, row]));
  return (feed) => {
    const row = agencies.get(feed.agencyHint) ?? {};
    const primary = feed === region.feeds[0];
    return {
      url: row.sourceUrl,
      start: row.start ?? (primary ? meta?.updated : undefined),
      end: row.end ?? (primary && region.feeds.length === 1 ? meta?.end : undefined),
      modified: row.modified,
    };
  };
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Read every publication of one feed that could be had, and pick the one the
 * atlas shows: the one in force today. The others go into trips.json, each for
 * its own days.
 */
async function ingestPublications(region, feed, acquired, today) {
  const pieces = [];
  let missing = null;
  for (const { publication, outcome } of acquired) {
    if (!outcome.dir) {
      missing ??= outcome;
      continue;
    }
    const piece = await ingestFeed(region, feed, publication.url, outcome.dir);
    if (rtcAkamaiUrl(publication.url)) {
      const { lastModified } = readFetchedRecord(join(CACHE, publication.zip));
      if (lastModified) piece.modified = lastModified;
    }
    pieces.push({ ...piece, outcome });
  }
  const chosen = publicationInForce(pieces.map((piece) => ({ ...piece.span, piece })), today);
  // The file that is missing may be the one that covers today.
  if (!chosen || (missing && !(chosen.start <= today && today <= chosen.end))) {
    throw new Error(`feed ${feed.slug} unavailable: ${missing?.message ?? "no publication"}`);
  }
  // Once a season's file has taken over, the one listed before it may go dark at any time.
  const inForce = acquired.findIndex(({ outcome }) => outcome === chosen.piece.outcome);
  for (const { row } of acquired.slice(0, inForce)) if (["failed", "fallback"].includes(row.status)) row.status = "retired";
  return { chosen: chosen.piece, others: pieces.filter((piece) => piece !== chosen.piece) };
}

/**
 * Build one city, all-or-nothing.
 *
 * Every feed is attempted, even after one fails, so each outcome is reported.
 * The city is only written when every feed produced usable data (fresh,
 * cached or fallback) and the merge passed the coverage assert. Otherwise the
 * previous atlas stays on disk. A real failure is returned for `refreshFailures`.
 * A stale-edge skip is returned separately and is not a failure.
 */
async function ingestRegion(region, force, feedRows) {
  const today = montrealYyyymmdd();
  const dest = join(OUT, region.city);
  const committedFor = readCommitted(dest, region);
  const acquired = region.feeds.map((feed) => {
    const committed = committedFor(feed);
    const publications = feed.publications.map((publication) => {
      // The committed dates only say anything about the address they came from.
      const known = !committed.url || committed.url === publication.url ? committed : {};
      const outcome = acquireFeed(feed, publication, force, known);
      const row = { city: region.city, feed: feed.slug, agency: feed.agencyHint, url: publication.url, ...outcome, dir: undefined };
      feedRows.push(row);
      return { publication, outcome, row };
    });
    // Until the city is rebuilt, what is on disk is what riders have.
    if (committed.end) publications[0].row.coverageEnd = committed.end;
    return { feed, publications };
  });

  const outcomes = acquired.flatMap(({ feed, publications }) => publications.map(({ outcome }) => ({ feed, outcome })));
  const skipped = outcomes.find(({ outcome }) => outcome.status === "stale-edge");
  const staleEdge = skipped
    ? describeStaleEdgeSkip(region.city, skipped.feed, skipped.outcome.liveDate, skipped.outcome.committedDate)
    : null;
  const dead = acquired.find(({ publications }) => publications.every(({ outcome }) => outcome.status === "failed"));
  if (dead) {
    const why = dead.publications[0].outcome.message;
    return { failure: describeRefreshFailure(region.city, dead.feed, `feed ${dead.feed.slug} unavailable: ${why}`), staleEdge };
  }
  if (skipped && !skipped.outcome.dir) {
    console.log(`  .. ${region.city}: ${staleEdge.message} — committed atlas kept, no downgrade.`);
    return { staleEdge };
  }

  let merged;
  let trips;
  const pieces = [];
  try {
    const others = [];
    for (const { feed, publications } of acquired) {
      const found = await ingestPublications(region, feed, publications, today);
      const known = [found.chosen, ...found.others];
      const { end, resumes } = coveredThrough(known.map((piece) => piece.span), today);
      Object.assign(publications[0].row, { coverageEnd: end, ...(resumes ? { resumes } : {}) });
      found.chosen.meta.end = end;
      pieces.push(found.chosen);
      others.push(...found.others);
    }
    merged = mergePieces(region, pieces);
    await runCoverageAssert(merged);
    trips = packTrips(
      [...pieces, ...others, ...carriedPieces(dest, pieces, others, today)].map((piece) => ({
        agency: piece.agency ?? piece.meta.agencyId,
        start: piece.start ?? piece.span.start,
        dates: piece.dates,
        patterns: piece.patterns,
        services: pieces.includes(piece) ? piece.services : [],
        routes: piece.routes,
        stops: piece.stops,
      })),
      { routes: new Set(merged.routes.map((route) => route.id)), stops: new Set(merged.stops.map((stop) => stop.id)) },
    );
  } catch (error) {
    return { failure: describeRefreshFailure(region.city, null, error, ROOT), staleEdge };
  }

  const stale = acquired.flatMap(({ feed }, i) =>
    pieces[i].outcome.status === "fallback" ? [{ feed, outcome: pieces[i].outcome }] : [],
  );
  if (stale.length) merged.meta.staleFeeds = stale.map(({ feed, outcome }) => staleFeedRecord(feed, outcome));

  const { meta, timetable, ...network } = merged;
  // One name for the whole set. A phone that holds last hour's atlas and this
  // hour's trips has services numbered one way and trips numbered another.
  meta.build = createHash("sha256").update(JSON.stringify([meta, network, timetable, trips])).digest("hex").slice(0, 16);

  mkdirSync(dest, { recursive: true });
  const staged = [];
  try {
    staged.push(stageJson(join(dest, "atlas.json"), { meta, ...network }));
    staged.push(stageJson(join(dest, "timetable.json"), timetable));
    staged.push(stageJson(join(dest, "trips.json"), { build: meta.build, ...trips }));
    staged.push(stageJson(join(dest, "meta.json"), meta));
  } catch (error) {
    discardStaged(staged);
    throw error;
  }
  commitStaged(staged);
  console.log(
    `  wrote ${region.city}: ${merged.routes.length} routes, ${merged.stops.length} stops, ${merged.services.length} services, build ${meta.build}` +
      (stale.length ? ` — STALE: ${stale.map(({ feed }) => feed.slug).join(", ")} from fallback archive` : ""),
  );
  return { built: true, staleEdge };
}

/** The days an agency's new files leave out and the committed ones still know, from yesterday on. */
function carriedPieces(dest, pieces, others, today) {
  const atlas = readJson(join(dest, "atlas.json"));
  const trips = readJson(join(dest, "trips.json"));
  const yesterday = stampOf(dayOf(today) - 1);
  return pieces.flatMap((piece) => {
    const agency = piece.meta.agencyId;
    const starts = [piece, ...others.filter((other) => other.meta.agencyId === agency)].map((other) => other.span.start);
    const carried = carriedOver({ trips, atlas, agency, from: yesterday, until: starts.sort()[0] });
    if (carried) console.log(`  ${agency}: ${carried.start} up to its new file's first day comes from the committed trips`);
    return carried ?? [];
  });
}

/** Delete cached archives of addresses that are no longer registered. */
function dropRetiredArchives(regions) {
  const registered = new Set(regions.flatMap((region) => region.feeds.flatMap((feed) => feed.publications.map(({ zip }) => zip))));
  if (!existsSync(CACHE)) return;
  for (const name of readdirSync(CACHE)) {
    if (!name.endsWith(".zip") || registered.has(name)) continue;
    rmSync(join(CACHE, name), { force: true });
    rmSync(fetchedRecordPath(join(CACHE, name)), { force: true });
  }
}

async function main() {
  const args = parseIngestArgs(process.argv, process.env);
  const catalog = loadCatalogFromFile(REGISTRY_PATH);
  const regions = regionsFromCatalog(catalog);
  const wanted = selectRegions(regions, args.city);
  const feeds = [];
  const cityFailures = [];
  const staleEdges = [];
  let citiesBuilt = 0;

  for (const region of wanted) {
    const outcome = await ingestRegion(region, args.force, feeds);
    if (outcome?.failure) {
      cityFailures.push(outcome.failure);
      if (outcome.staleEdge) staleEdges.push(outcome.staleEdge);
      console.error(`  !! skipped ${region.city}, previous atlas kept: ${outcome.failure.message}`);
    } else {
      if (outcome?.staleEdge) staleEdges.push(outcome.staleEdge);
      if (outcome?.built) citiesBuilt += 1;
    }
  }

  dropRetiredArchives(regions);
  const settled = settleRefreshRun({ citiesBuilt, feeds, cityFailures, staleEdges, endingFeeds: endingFeeds(feeds) });
  const report = settled.report;
  const reportPath = process.env.GTFS_REFRESH_REPORT || join(CACHE, "refresh-report.json");
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  const code = settled.code;
  // Every city failing for a real error is not one agency's outage — it is our
  // breakage, or the network is gone. Change nothing, so a broken run cannot
  // quietly republish the same bytes as if it had checked them. A stale-edge
  // no-op is not that case: refreshFailures stays empty and the index is
  // rewritten only when its other content actually changed upstream.
  if (code !== EXIT_FAILED) writeIndexFromDisk(OUT, regions, settled.refreshFailures);

  console.log(`\n${summaryMarkdown(report)}`);
  console.log(`Refresh report: ${relative(ROOT, reportPath)}`);
  if (code === EXIT_FAILED) console.error("No city could be rebuilt; nothing was written.");
  return code;
}

function isEntrypoint() {
  const arg = process.argv[1];
  if (!arg) return false;
  return import.meta.url === pathToFileURL(resolve(arg)).href;
}

if (isEntrypoint()) {
  process.exitCode = await main();
}
