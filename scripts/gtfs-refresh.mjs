/**
 * Refresh-outcome bookkeeping for the GTFS ingest. Import-safe: no network,
 * no writes, so every rule here is testable without touching an agency host.
 *
 * Each feed ends a run in exactly one state:
 *
 *   fresh    — fetched from the agency this run and validated.
 *   cached   — not fetched (no --force); the local archive was reused on
 *              purpose. Local development only; CI always runs --force.
 *   fallback — the fetch failed, so the last good archive was used instead.
 *              The atlas is valid but may be out of date, and says so.
 *   failed   — the fetch failed and there was no last good archive.
 *   retired  — a season's file that has been followed by the next one, and could
 *              not be fetched any more. Nobody needs it. Not a failure.
 *   stale-edge — the live CDN publication is strictly older than the atlas
 *              already committed. The atlas is not taken back to it: the
 *              archive it was built from is used again, or, without that
 *              archive, the city is not rewritten. This is not a failure:
 *              the run stays green and index.json `refreshFailures` is not
 *              touched. The skip is recorded on the refresh report (`staleEdges`)
 *              and in the job log.
 *
 * A city is only rebuilt when every one of its feeds has usable data. One
 * `failed` feed leaves that city's previous atlas on disk untouched: a stale
 * complete city beats a fresh amputated one, because a rider searching an RTL
 * stop in a Montréal atlas with RTL dropped would get "no such stop" rather
 * than "not refreshed". (Design carried forward from 559ce02.)
 */

const MAX_MESSAGE = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Exit codes for scripts/ingest-gtfs.mjs. */
export const EXIT_OK = 0;
/** Nothing was written: our breakage or a dead network, not one agency. */
export const EXIT_FAILED = 1;
/** An atlas was written, but at least one feed is not fresh. */
export const EXIT_DEGRADED = 3;
/** A feed this close to its last day, with no successor registered, turns the run red. */
export const ENDING_ALARM_DAYS = 3;

/**
 * curl flags for one official archive.
 *
 * --connect-timeout 30   An unreachable host fails in 30 s instead of the
 *                        kernel's ~135 s SYN timeout (observed on STM).
 * --retry 5 --retry-all-errors
 *                        Plain --retry only retries curl's "transient" set
 *                        (timeouts, 408/429/5xx). --retry-all-errors extends
 *                        it to everything, including refused connections, DNS
 *                        and TLS failures and 4xx such as RTL's 403.
 * --retry-delay 30       Fixed 30 s between attempts. The old default backoff
 *                        was 1, 2, 4 s — 7 s in total, useless against an
 *                        outage. A fixed delay also disables that backoff.
 * --speed-limit/-time    A connection that stalls mid-transfer (<1 KB/s for
 *                        60 s) is abandoned and retried, so a slow-loris body
 *                        cannot hang the job either.
 * --no-progress-meter    Keeps CI logs readable. Unlike -s it still prints the
 *                        "Will retry in 30 seconds" lines.
 *
 * Worst case for a dead host: 6 attempts x 30 s + 5 x 30 s ≈ 5.5 min.
 *
 * cdn.rtcquebec.ca is Akamai. On 2026-12-19 the cache key ignored query
 * strings and client Cache-Control, so one edge kept serving the 20261218 zip
 * (TCP_HIT) while another had already served 20261219. cacheBust still sends
 * no-cache headers and a `?_=` token: an edge that revalidates will reach the
 * newer object, and a caller that still receives an older feed_start_date
 * must not replace the committed atlas (see stalePublication).
 */
export const CACHE_BYPASS_HEADERS = ["Cache-Control: no-cache", "Pragma: no-cache"];

export function cacheBypassCurlArgs() {
  return CACHE_BYPASS_HEADERS.flatMap((value) => ["-H", value]);
}

/** Append a cache-busting query param without dropping an existing query. */
export function cacheBustUrl(url, token) {
  const value = String(token ?? "");
  if (!value) return url;
  return `${url}${url.includes("?") ? "&" : "?"}_=${encodeURIComponent(value)}`;
}

/** True for the RTC open-data host whose Akamai edges disagree. */
export function rtcAkamaiUrl(url) {
  try {
    return new URL(url).hostname === "cdn.rtcquebec.ca";
  } catch {
    return false;
  }
}

/**
 * A real calendar day in YYYYMMDD, or "" when the text is missing, not eight
 * digits, or not a date (20260231, 20251301). Fixed-width YYYYMMDD then
 * orders chronologically, including across a year boundary.
 */
export function canonicalPublicationDate(value) {
  const text = String(value ?? "").trim();
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (!match) return "";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return "";
  return text;
}

/**
 * Directional comparison of a live feed_start_date against the committed atlas.
 *
 *   match         — same publication. Full validation.
 *   stale-edge    — live is strictly older. The only case that may relax
 *                   cross-publication geometry, hops and timetable checks.
 *   atlas-behind  — live is strictly newer. Do not relax.
 *   unreadable    — either side is missing or not a real YYYYMMDD. Do not relax.
 */
export function publicationVerdict(liveStart, atlasStart) {
  const live = canonicalPublicationDate(liveStart);
  const atlas = canonicalPublicationDate(atlasStart);
  if (!live || !atlas) return "unreadable";
  if (live === atlas) return "match";
  if (live < atlas) return "stale-edge";
  return "atlas-behind";
}

/**
 * True only for a proven stale CDN edge (live strictly older, both dates real).
 * A newer live feed and an unreadable date are not skew: callers must not
 * treat a false result as permission to skip validation.
 */
export function publicationSkew(liveStart, atlasStart) {
  return publicationVerdict(liveStart, atlasStart) === "stale-edge";
}

/**
 * What Gate A does with one feed.
 *
 * `rtcPrimary` is set only for the RTC Akamai feed. Every other agency
 * (STLévis, STM, STL, RTL, STS, STTR) stays on strict full comparison no
 * matter how the dates sit. For RTC:
 *
 *   strict       — dates match. Exact routes, sequences, polylines, hops,
 *                  timetable minutes and service ids. Verdict `match`.
 *   stale-edge   — live < atlas. Route count, route ids and short names still
 *                  fail the run; cross-publication geometry, hops and timetable
 *                  minutes are the other publication, not a bug in this one.
 *   fail         — live > atlas, or a date is missing or not a real YYYYMMDD.
 *                  Validation is not relaxed. The message names both dates.
 */
export function trajectoryPublicationDecision({ rtcPrimary, liveStart, atlasStart }) {
  if (!rtcPrimary) return { mode: "strict", verdict: "match", relax: false, message: "" };
  const verdict = publicationVerdict(liveStart, atlasStart);
  const live = canonicalPublicationDate(liveStart);
  const atlas = canonicalPublicationDate(atlasStart);
  if (verdict === "match") return { mode: "strict", verdict: "match", relax: false, message: "", liveDate: live, atlasDate: atlas };
  if (verdict === "stale-edge") {
    return { mode: "stale-edge", verdict: "stale-edge", relax: true, message: "", liveDate: live, atlasDate: atlas };
  }
  if (verdict === "atlas-behind") {
    return {
      mode: "fail",
      verdict: "atlas-behind",
      relax: false,
      liveDate: live,
      atlasDate: atlas,
      message:
        `live RTC feed_start_date ${live} is newer than committed atlas ${atlas}; ` +
        "the committed atlas is behind live RTC and ingest must refresh. " +
        "Gate A will not relax geometry, hop, or timetable checks.",
    };
  }
  const liveLabel = String(liveStart ?? "").trim() || "missing";
  const atlasLabel = String(atlasStart ?? "").trim() || "missing";
  return {
    mode: "fail",
    verdict: "unreadable",
    relax: false,
    message:
      `RTC publication dates are missing or not a real YYYYMMDD (live=${liveLabel} atlas=${atlasLabel}); ` +
      "refusing to relax Gate A.",
  };
}

/**
 * Whether a downloaded RTC zip may replace the committed atlas.
 *
 *   adopt             — live is equal or newer, or there is no committed date
 *                       to protect. The caller still validates the archive.
 *   skip-stale-edge   — live is a real date strictly older than the committed
 *                       atlas. Do not write. Not a failure.
 *   fail              — a committed date exists and the live date is missing
 *                       or not a real YYYYMMDD. Do not write. This is a real
 *                       failure: an undated zip must not be able to downgrade
 *                       a dated atlas, and it must not exit 0 as a stale edge.
 */
export function rtcDownloadDisposition(liveStart, committedStart) {
  const live = canonicalPublicationDate(liveStart);
  const committed = canonicalPublicationDate(committedStart);
  if (!committed) return { action: "adopt", liveDate: live, committedDate: "" };
  if (!live) {
    const liveLabel = String(liveStart ?? "").trim() || "missing";
    return {
      action: "fail",
      liveDate: "",
      committedDate: committed,
      message:
        `refusing to adopt RTC zip: live feed_start_date ${liveLabel} is not a real YYYYMMDD ` +
        `and the committed atlas is ${committed}`,
    };
  }
  if (live < committed) return { action: "skip-stale-edge", liveDate: live, committedDate: committed };
  return { action: "adopt", liveDate: live, committedDate: committed };
}

/**
 * The downloaded publication is older than the one already committed.
 * Equal or newer dates are not stale. Unreadable dates are not a stale-edge
 * no-op either: see rtcDownloadDisposition, which fails closed on them.
 */
export function stalePublication(downloadedStart, committedStart) {
  return rtcDownloadDisposition(downloadedStart, committedStart).action === "skip-stale-edge";
}

export class StalePublicationError extends Error {
  constructor(downloadedStart, committedStart) {
    super(
      `stale CDN publication feed_start_date ${downloadedStart} is older than committed ${committedStart}`,
    );
    this.name = "StalePublicationError";
    this.liveDate = String(downloadedStart || "");
    this.committedDate = String(committedStart || "");
  }
}

/**
 * A non-failure record for a stale CDN edge. No timestamp: a repeated skip
 * stays byte-identical. This record is not a refreshFailures entry.
 */
export function describeStaleEdgeSkip(city, feed, liveDate, committedDate) {
  const record = {
    city: String(city || "unknown"),
    liveDate: String(liveDate || ""),
    committedDate: String(committedDate || ""),
    message: `stale CDN edge skipped: live feed_start_date ${liveDate} < committed atlas ${committedDate}`,
  };
  if (feed && typeof feed === "object") {
    if (feed.slug) record.feed = String(feed.slug);
    if (feed.agencyHint) record.agency = String(feed.agencyHint);
  }
  return record;
}

/** Last occurrence of each header in a curl -D dump (redirects append). */
export function parseResponseHeaders(text) {
  const headers = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const split = line.indexOf(":");
    if (split <= 0) continue;
    headers[line.slice(0, split).trim().toLowerCase()] = line.slice(split + 1).trim();
  }
  return {
    etag: headers.etag || "",
    lastModified: headers["last-modified"] || "",
    xCache: headers["x-cache"] || "",
    age: headers.age || "",
  };
}

export function curlArgs(url, outPath, maxBytes, options = {}) {
  const extra = [];
  let finalUrl = url;
  if (options.cacheBust) {
    extra.push(...cacheBypassCurlArgs());
    finalUrl = cacheBustUrl(url, options.bustToken || Date.now());
  }
  if (options.headerPath) extra.push("-D", options.headerPath);
  return [
    "-L",
    "--fail",
    "--no-progress-meter",
    "--connect-timeout", "30",
    "--retry", "5",
    "--retry-all-errors",
    "--retry-delay", "30",
    "--speed-limit", "1024",
    "--speed-time", "60",
    "--max-filesize", String(maxBytes),
    "--proto", "=https",
    "--proto-redir", "=https",
    ...extra,
    "-o", outPath,
    finalUrl,
  ];
}

const CURL_EXIT_NAMES = {
  6: "could not resolve host",
  7: "could not connect",
  22: "HTTP error response",
  28: "timed out",
  35: "TLS handshake failed",
  56: "connection reset while receiving",
  60: "TLS certificate rejected",
  63: "archive larger than the size cap",
};

/**
 * One line, absolute paths stripped, length bounded.
 *
 * Deliberately carries no timestamp: a repeated outage must produce a
 * byte-identical record so the refresh workflow's "unchanged" check keeps
 * holding and a dead feed cannot churn a commit every six hours.
 */
export function refreshFailureMessage(error, root = "") {
  // execFileSync failures carry the exit code in `status` and the command line
  // in the message ("Command failed: curl …"); they do not carry spawnargs.
  const status = error && typeof error === "object" ? error.status : undefined;
  const isCurl = error instanceof Error && error.message.startsWith("Command failed: curl ");
  if (isCurl && Number.isInteger(status)) {
    const name = CURL_EXIT_NAMES[status];
    return `download failed: curl exit ${status}${name ? ` (${name})` : ""}`;
  }
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const line = raw.split("\n", 1)[0].trim();
  const trimmed = root ? line.replaceAll(`${root}/`, "") : line;
  if (!trimmed) return "unknown error";
  return trimmed.length > MAX_MESSAGE ? `${trimmed.slice(0, MAX_MESSAGE - 3)}...` : trimmed;
}

/** Whole days, one decimal, never negative. */
export function ageDays(fetchedAt, now = Date.now()) {
  const then = Date.parse(fetchedAt);
  if (!Number.isFinite(then)) return null;
  return Math.max(0, Math.round(((now - then) / DAY_MS) * 10) / 10);
}

/** "3.2 days" / "5 hours" — for logs and the job summary, never for the atlas. */
export function formatAge(fetchedAt, now = Date.now()) {
  const then = Date.parse(fetchedAt);
  if (!Number.isFinite(then)) return "unknown age";
  const hours = Math.max(0, (now - then) / (60 * 60 * 1000));
  if (hours < 48) return `${Math.round(hours)} hour${Math.round(hours) === 1 ? "" : "s"}`;
  return `${(hours / 24).toFixed(1)} days`;
}

/**
 * The staleness record stamped into a city's meta for every fallback feed.
 *
 * It carries the absolute time the archive was last fetched successfully, not
 * an age: an age would change every run and churn a commit every six hours,
 * while `fetchedAt` stays byte-identical for as long as the same fallback is
 * in use. Consumers compute the age against their own clock.
 */
export function staleFeedRecord(feed, outcome) {
  return {
    agency: String(feed.agencyHint || ""),
    feed: String(feed.slug || ""),
    fetchedAt: outcome.fetchedAt || null,
    reason: outcome.message || "unknown error",
  };
}

/** A published record of one city that could not be rebuilt at all. */
export function describeRefreshFailure(city, feed, error, root = "") {
  const record = { city: String(city || "unknown") };
  if (feed && typeof feed === "object") {
    if (feed.slug) record.feed = String(feed.slug);
    if (feed.agencyHint) record.agency = String(feed.agencyHint);
    if (feed.url) record.url = String(feed.url);
  }
  record.message = typeof error === "string" ? error : refreshFailureMessage(error, root);
  return record;
}

/**
 * The index.json payload.
 *
 * `cities[]` keeps its invariant — every entry has an atlas on disk and is
 * loadable — so skipped cities are published beside it, not inside it. The
 * key is omitted when nothing failed, so a healthy index is byte-identical to
 * one written before this existed. Fallback staleness lives in each city's
 * own meta (`staleFeeds`), which cities[] already mirrors.
 */
export function buildIndexPayload(builtAt, cities, failures = []) {
  const rows = (Array.isArray(failures) ? failures : []).filter(Boolean);
  return {
    builtAt,
    ...(rows.length ? { refreshFailures: rows } : {}),
    cities: Array.isArray(cities) ? cities : [],
  };
}

function countStaleEdges(report, feeds) {
  if (Number.isFinite(report.staleEdgeSkips)) return report.staleEdgeSkips;
  if (Array.isArray(report.staleEdges)) return report.staleEdges.length;
  return feeds.filter((row) => row && row.status === "stale-edge").length;
}

/**
 * Exit code for a finished run.
 *
 * A stale CDN edge (live publication strictly older than the committed atlas)
 * is not a failure: the run is EXIT_OK when every other feed succeeded, even
 * if that city was not rewritten. A real feed failure or a real skipped city
 * is EXIT_DEGRADED when something was still built, and EXIT_FAILED when
 * nothing was built and there is no stale-edge explanation either. The
 * workflow commits whatever did refresh BEFORE it acts on a degraded code, so
 * a red run still ships the healthy cities.
 *
 * A feed about to run out with no successor registered is EXIT_DEGRADED too. It
 * downloaded perfectly; its riders are days from a blank board, and only a
 * person can go and find the agency's next file.
 */
export function runExitCode(report) {
  if (!report || typeof report !== "object") return EXIT_FAILED;
  const feeds = Array.isArray(report.feeds) ? report.feeds : [];
  const cityFailures = Array.isArray(report.cityFailures) ? report.cityFailures.filter(Boolean) : [];
  const skipped = Number.isFinite(report.citiesSkipped) ? report.citiesSkipped : cityFailures.length;
  const staleSkips = countStaleEdges(report, feeds);
  const realFeedFailure = feeds.some((row) => row && (row.status === "fallback" || row.status === "failed"));
  const realCityFailure = skipped > 0 || cityFailures.length > 0;
  const runningOut = (Array.isArray(report.endingFeeds) ? report.endingFeeds : []).some(
    (row) => row && row.daysLeft <= ENDING_ALARM_DAYS,
  );
  const built = Number(report.citiesBuilt) || 0;
  if (!realFeedFailure && !realCityFailure && !runningOut && (built > 0 || staleSkips > 0)) return EXIT_OK;
  if (built === 0) return EXIT_FAILED;
  if (realFeedFailure || realCityFailure || runningOut) return EXIT_DEGRADED;
  return EXIT_OK;
}

/**
 * The exit code, the index.json failure list, and the stale-edge notices for
 * one finished run.
 *
 * `refreshFailures` is only real city failures. Stale-edge skips stay on
 * `staleEdges` (the refresh report and the job log). They are not written
 * into index.json, so a healthy newer atlas does not churn a commit.
 */
export function settleRefreshRun(report) {
  const cityFailures = (Array.isArray(report?.cityFailures) ? report.cityFailures : []).filter(Boolean);
  const staleEdges = (Array.isArray(report?.staleEdges) ? report.staleEdges : []).filter(Boolean);
  const settled = {
    citiesBuilt: Number(report?.citiesBuilt) || 0,
    citiesSkipped: cityFailures.length,
    staleEdgeSkips: staleEdges.length,
    feeds: Array.isArray(report?.feeds) ? report.feeds : [],
    cityFailures,
    staleEdges,
    endingFeeds: Array.isArray(report?.endingFeeds) ? report.endingFeeds : [],
  };
  return {
    code: runExitCode(settled),
    refreshFailures: cityFailures,
    staleEdges,
    report: settled,
  };
}

/** One line for a feed from `endingFeeds` (scripts/gtfs-coverage.mjs). */
export function describeEndingFeed(row) {
  const when = row.daysLeft < 0 ? `ended on ${row.coverageEnd}` : `ends on ${row.coverageEnd} (${row.daysLeft} day(s) left)`;
  const after = row.resumes
    ? `the next one registered only starts on ${row.resumes}`
    : "no later publication is registered";
  return `${when} and ${after}. Add the agency's next file as \`next\` in src/lib/registry.json.`;
}

/** Markdown for $GITHUB_STEP_SUMMARY. */
export function summaryMarkdown(report, now = Date.now()) {
  const lines = [];
  const code = runExitCode(report);
  const staleEdges = Array.isArray(report?.staleEdges) ? report.staleEdges : [];
  if (code === EXIT_OK && staleEdges.length) {
    lines.push("### GTFS refresh: healthy — stale CDN edge kept the newer atlas", "");
  } else if (code === EXIT_OK) {
    lines.push("### GTFS refresh: all feeds fresh", "");
  } else if (code === EXIT_DEGRADED) {
    lines.push("### ⚠️ GTFS refresh: DEGRADED — not every feed is fresh", "");
  } else {
    lines.push("### ❌ GTFS refresh failed — no city could be rebuilt", "");
  }
  lines.push("| City | Feed | Status | Data age | Detail |", "| --- | --- | --- | --- | --- |");
  for (const row of report.feeds) {
    const age = row.fetchedAt ? formatAge(row.fetchedAt, now) : "—";
    const status =
      row.status === "fallback"
        ? "**FALLBACK (stale)**"
        : row.status === "failed"
          ? "**FAILED**"
          : row.status === "stale-edge"
            ? "stale-edge (kept newer atlas)"
            : row.status;
    lines.push(`| ${row.city} | ${row.feed} | ${status} | ${row.status === "fresh" ? "just fetched" : age} | ${row.message || ""} |`);
  }
  for (const row of report.cityFailures || []) {
    lines.push("", `- **${row.city}** kept its previous atlas: ${row.message}`);
  }
  for (const row of staleEdges) {
    lines.push(
      "",
      `- **${row.city}** stale CDN edge skipped (not a failure): live ${row.liveDate} < committed ${row.committedDate}. The newer atlas was kept.`,
    );
  }
  for (const row of report.endingFeeds || []) {
    lines.push("", `- **${row.city}/${row.feed}** ${describeEndingFeed(row)}`);
  }
  if (code === EXIT_DEGRADED) {
    lines.push(
      "",
      "Fallback feeds were rebuilt from their last good archive. Their city's",
      "`meta.staleFeeds` in `public/data/<city>/meta.json` and `index.json` records",
      "when that archive was fetched. Real skips are listed in `refreshFailures`.",
      "A stale CDN edge is not one of those skips.",
      "Cities that refreshed normally were committed before this run was marked failed.",
    );
  }
  return `${lines.join("\n")}\n`;
}
