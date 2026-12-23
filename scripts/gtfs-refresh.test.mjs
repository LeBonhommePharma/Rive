// Part of `npm test`. The refresh workflow also runs this file on its own,
// before every ingest: node --test scripts/gtfs-refresh.test.mjs
// Kept beside the ingest rather than in src/lib: it tests scripts/.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import {
  EXIT_DEGRADED,
  EXIT_FAILED,
  EXIT_OK,
  StalePublicationError,
  ageDays,
  buildIndexPayload,
  cacheBustUrl,
  canonicalPublicationDate,
  curlArgs,
  describeRefreshFailure,
  describeStaleEdgeSkip,
  formatAge,
  parseResponseHeaders,
  publicationSkew,
  publicationVerdict,
  refreshFailureMessage,
  rtcAkamaiUrl,
  rtcDownloadDisposition,
  runExitCode,
  settleRefreshRun,
  staleFeedRecord,
  stalePublication,
  summaryMarkdown,
  trajectoryPublicationDecision,
} from "./gtfs-refresh.mjs";

const flagValue = (args, flag) => args[args.indexOf(flag) + 1];

test("curl bounds the connect, retries every error class, and waits between attempts", () => {
  const args = curlArgs("https://example.test/gtfs.zip", "/tmp/out.zip.part", 1234);
  assert.equal(flagValue(args, "--connect-timeout"), "30");
  assert.equal(flagValue(args, "--retry"), "5");
  assert.ok(args.includes("--retry-all-errors"));
  assert.equal(flagValue(args, "--retry-delay"), "30");
  assert.ok(args.includes("--fail"));
  assert.ok(args.includes("--no-progress-meter"));
  assert.ok(!args.includes("-s") && !args.includes("--silent"), "-s would hide the retry warnings");
  assert.equal(flagValue(args, "--max-filesize"), "1234");
  assert.equal(flagValue(args, "--proto"), "=https");
  assert.equal(flagValue(args, "--proto-redir"), "=https");
  assert.equal(flagValue(args, "-o"), "/tmp/out.zip.part");
  assert.equal(args.at(-1), "https://example.test/gtfs.zip");
});

test("RTC cache-bust sends no-cache headers and a query token without dropping the path", () => {
  assert.equal(cacheBustUrl("https://cdn.rtcquebec.ca/a.zip", "abc"), "https://cdn.rtcquebec.ca/a.zip?_=abc");
  assert.equal(cacheBustUrl("https://cdn.rtcquebec.ca/a.zip?x=1", "a b"), "https://cdn.rtcquebec.ca/a.zip?x=1&_=a%20b");
  assert.equal(rtcAkamaiUrl("https://cdn.rtcquebec.ca/Site_Internet/DonneesOuvertes/googletransit.zip"), true);
  assert.equal(rtcAkamaiUrl("https://www.stm.info/sites/default/files/gtfs/gtfs_stm.zip"), false);
  assert.equal(rtcAkamaiUrl("not a url"), false);

  const args = curlArgs("https://cdn.rtcquebec.ca/a.zip", "/tmp/out.zip.part", 99, {
    cacheBust: true,
    bustToken: "t1",
    headerPath: "/tmp/h.txt",
  });
  assert.ok(args.includes("Cache-Control: no-cache"));
  assert.ok(args.includes("Pragma: no-cache"));
  assert.equal(flagValue(args, "-D"), "/tmp/h.txt");
  assert.equal(flagValue(args, "--max-filesize"), "99");
  assert.equal(args.at(-1), "https://cdn.rtcquebec.ca/a.zip?_=t1");
  // The default download stays byte-compatible for every other agency.
  const plain = curlArgs("https://example.test/gtfs.zip", "/tmp/out.zip.part", 99);
  assert.equal(plain.at(-1), "https://example.test/gtfs.zip");
  assert.ok(!plain.includes("Cache-Control: no-cache"));
});

test("publication dates are real YYYYMMDD values, including leap days and year boundaries", () => {
  assert.equal(canonicalPublicationDate("20261219"), "20261219");
  assert.equal(canonicalPublicationDate(" 20261219 "), "20261219");
  assert.equal(canonicalPublicationDate("20240229"), "20240229");
  assert.equal(canonicalPublicationDate("20261231") < canonicalPublicationDate("20270101"), true);
  for (const bad of ["", "   ", "not-a-date", "2026-12-18", "2026121", "20260231", "20251301", "20261200", "20250229", null, undefined]) {
    assert.equal(canonicalPublicationDate(bad), "", `expected unreadable: ${String(bad)}`);
  }
});

test("directional verdicts: match, stale-edge, atlas-behind, unreadable", () => {
  assert.equal(publicationVerdict("20261219", "20261219"), "match");
  assert.equal(publicationVerdict(" 20261219 ", "20261219"), "match");
  assert.equal(publicationVerdict("20261218", "20261219"), "stale-edge");
  assert.equal(publicationVerdict("20261231", "20270101"), "stale-edge");
  assert.equal(publicationVerdict("20261220", "20261219"), "atlas-behind");
  assert.equal(publicationVerdict("20270101", "20261231"), "atlas-behind");
  for (const live of ["", "not-a-date", "2026-12-18", "20260231", "20251301"]) {
    assert.equal(publicationVerdict(live, "20261219"), "unreadable", live);
  }
  assert.equal(publicationVerdict("20261219", ""), "unreadable");
  assert.equal(publicationVerdict("20261219", "not-a-date"), "unreadable");
  assert.equal(publicationVerdict("", ""), "unreadable");
  // The boolean is true only for a proven older edge. A newer live feed must
  // not look like skew, and an unreadable date must not look like a match.
  assert.equal(publicationSkew("20261218", "20261219"), true);
  assert.equal(publicationSkew("20261220", "20261219"), false);
  assert.equal(publicationSkew("20261219", "20261219"), false);
  assert.equal(publicationSkew("not-a-date", "20261219"), false);
  assert.equal(publicationSkew("20260231", "20261219"), false);
});

test("Gate A relaxes only a stale RTC edge and keeps the other agencies strict", () => {
  const match = trajectoryPublicationDecision({ rtcPrimary: true, liveStart: "20261219", atlasStart: "20261219" });
  assert.equal(match.mode, "strict");
  assert.equal(match.verdict, "match");
  assert.equal(match.relax, false);

  const stale = trajectoryPublicationDecision({ rtcPrimary: true, liveStart: "20261218", atlasStart: "20261219" });
  assert.equal(stale.mode, "stale-edge");
  assert.equal(stale.verdict, "stale-edge");
  assert.equal(stale.relax, true);
  assert.equal(stale.liveDate, "20261218");
  assert.equal(stale.atlasDate, "20261219");

  const behind = trajectoryPublicationDecision({ rtcPrimary: true, liveStart: "20261220", atlasStart: "20261219" });
  assert.equal(behind.mode, "fail");
  assert.equal(behind.verdict, "atlas-behind");
  assert.equal(behind.relax, false);
  assert.match(behind.message, /20261220/);
  assert.match(behind.message, /20261219/);
  assert.match(behind.message, /ingest must refresh/);
  assert.match(behind.message, /will not relax/);

  const missing = trajectoryPublicationDecision({ rtcPrimary: true, liveStart: "", atlasStart: "20261219" });
  assert.equal(missing.mode, "fail");
  assert.equal(missing.verdict, "unreadable");
  assert.equal(missing.relax, false);
  assert.match(missing.message, /live=missing/);
  assert.match(missing.message, /refusing to relax/);

  const garbage = trajectoryPublicationDecision({ rtcPrimary: true, liveStart: "20260231", atlasStart: "nope" });
  assert.equal(garbage.mode, "fail");
  assert.equal(garbage.verdict, "unreadable");
  assert.equal(garbage.relax, false);

  for (const agency of ["STLévis", "STM", "STL", "RTL", "STS", "STTR"]) {
    const decision = trajectoryPublicationDecision({
      rtcPrimary: false,
      liveStart: "19990101",
      atlasStart: "20991231",
    });
    assert.equal(decision.mode, "strict", agency);
    assert.equal(decision.verdict, "match", agency);
    assert.equal(decision.relax, false, agency);
  }
});

test("an older RTC publication is refused and an undated zip is not a stale-edge no-op", () => {
  assert.equal(stalePublication("20261218", "20261219"), true);
  assert.equal(stalePublication("20261219", "20261219"), false);
  assert.equal(stalePublication("20261220", "20261219"), false);
  assert.equal(stalePublication("", "20261219"), false);
  assert.equal(stalePublication("20261218", ""), false);
  assert.equal(stalePublication("20260231", "20261219"), false);
  assert.equal(rtcDownloadDisposition("20261219", "20261219").action, "adopt");
  assert.equal(rtcDownloadDisposition("20261220", "20261219").action, "adopt");
  assert.equal(rtcDownloadDisposition("20261218", "").action, "adopt");
  const stale = rtcDownloadDisposition("20261218", "20261219");
  assert.equal(stale.action, "skip-stale-edge");
  assert.equal(stale.liveDate, "20261218");
  assert.equal(stale.committedDate, "20261219");
  for (const live of ["", "not-a-date", "20260231", "2026-12-18"]) {
    const refused = rtcDownloadDisposition(live, "20261219");
    assert.equal(refused.action, "fail", live);
    assert.match(refused.message, /refusing to adopt/);
    assert.match(refused.message, /20261219/);
  }
  const error = new StalePublicationError("20261218", "20261219");
  assert.equal(error.liveDate, "20261218");
  assert.equal(error.committedDate, "20261219");
  assert.equal(
    refreshFailureMessage(error),
    "stale CDN publication feed_start_date 20261218 is older than committed 20261219",
  );
});

test("curl header dumps keep the last Last-Modified and ETag", () => {
  const parsed = parseResponseHeaders(
    [
      "HTTP/2 200",
      "etag: \"old\"",
      "last-modified: Fri, 18 Dec 2026 00:33:08 GMT",
      "x-cache: TCP_HIT from a2-17-209-228.deploy.akamaitechnologies.com (AkamaiGHost/22.7.2.2) (-)",
      "",
    ].join("\n"),
  );
  assert.equal(parsed.etag, "\"old\"");
  assert.equal(parsed.lastModified, "Fri, 18 Dec 2026 00:33:08 GMT");
  assert.match(parsed.xCache, /TCP_HIT/);
  assert.equal(parsed.age, "");
});

test("curl failures are named by exit code, without paths or timestamps", () => {
  // A real execFileSync failure, not a hand-built one: a closed local port
  // gives curl exit 7 with no network involved.
  let real;
  try {
    execFileSync("curl", curlArgs("https://127.0.0.1:1/gtfs.zip", "/dev/null", 1).map((a) => (a === "5" ? "0" : a)), { stdio: "pipe" });
  } catch (error) {
    real = error;
  }
  assert.ok(real, "curl should have failed");
  assert.equal(refreshFailureMessage(real), "download failed: curl exit 7 (could not connect)");
  const timeout = Object.assign(new Error("Command failed: curl -o /home/runner/x/.cache/gtfs/stm.zip.part …"), { status: 28 });
  assert.equal(refreshFailureMessage(timeout), "download failed: curl exit 28 (timed out)");
  const unknown = Object.assign(new Error("Command failed: curl x"), { status: 99 });
  assert.equal(refreshFailureMessage(unknown), "download failed: curl exit 99");
  // Other commands keep their own message.
  const unzip = Object.assign(new Error("Command failed: unzip -Z1 a.zip"), { status: 9 });
  assert.equal(refreshFailureMessage(unzip), "Command failed: unzip -Z1 a.zip");
});

test("non-curl errors are one line, root-relative, bounded", () => {
  assert.equal(refreshFailureMessage(new Error("bad /r/a/b.txt\nstack"), "/r"), "bad a/b.txt");
  assert.equal(refreshFailureMessage(new Error("x".repeat(500))).length, 200);
  assert.equal(refreshFailureMessage(""), "unknown error");
});

test("age is measured against the caller's clock", () => {
  const now = Date.parse("2026-09-27T12:00:00Z");
  assert.equal(ageDays("2026-09-24T12:00:00Z", now), 3);
  assert.equal(ageDays("not a date", now), null);
  assert.equal(formatAge("2026-09-27T07:00:00Z", now), "5 hours");
  assert.equal(formatAge("2026-09-20T00:00:00Z", now), "7.5 days");
  assert.equal(formatAge("garbage", now), "unknown age");
});

test("the staleness record carries an absolute fetch time, never an age", () => {
  const record = staleFeedRecord(
    { slug: "stm", agencyHint: "STM" },
    { status: "fallback", fetchedAt: "2026-09-20T00:00:00.000Z", message: "download failed: curl exit 28 (timed out)" },
  );
  assert.deepEqual(record, {
    agency: "STM",
    feed: "stm",
    fetchedAt: "2026-09-20T00:00:00.000Z",
    reason: "download failed: curl exit 28 (timed out)",
  });
  // Same fallback on the next run -> byte-identical record -> no commit churn.
  assert.equal(
    JSON.stringify(record),
    JSON.stringify(staleFeedRecord({ slug: "stm", agencyHint: "STM" }, { fetchedAt: record.fetchedAt, message: record.reason })),
  );
});

test("city failures name the feed and omit volatile detail", () => {
  assert.deepEqual(describeRefreshFailure("montreal", { slug: "rtl", agencyHint: "RTL", url: "https://r" }, "feed rtl unavailable"), {
    city: "montreal",
    feed: "rtl",
    agency: "RTL",
    url: "https://r",
    message: "feed rtl unavailable",
  });
});

test("a healthy index is unchanged; failures sit beside cities[]", () => {
  assert.deepEqual(Object.keys(buildIndexPayload("t", [{ city: "a" }])), ["builtAt", "cities"]);
  const withFailure = buildIndexPayload("t", [{ city: "a" }], [{ city: "b", message: "m" }]);
  assert.deepEqual(withFailure.refreshFailures, [{ city: "b", message: "m" }]);
  assert.deepEqual(withFailure.cities, [{ city: "a" }]);
});

const row = (status, extra = {}) => ({ city: "c", feed: `f-${status}`, status, ...extra });

test("exit code: fresh or deliberately cached is OK", () => {
  assert.equal(runExitCode({ citiesBuilt: 2, citiesSkipped: 0, feeds: [row("fresh"), row("cached")] }), EXIT_OK);
});

test("exit code: any fallback, failed feed or skipped city is DEGRADED, never OK", () => {
  assert.equal(runExitCode({ citiesBuilt: 2, citiesSkipped: 0, feeds: [row("fresh"), row("fallback")] }), EXIT_DEGRADED);
  assert.equal(runExitCode({ citiesBuilt: 1, citiesSkipped: 1, feeds: [row("fresh"), row("failed")] }), EXIT_DEGRADED);
  // A city skipped for a non-fetch reason (e.g. the coverage assert) is degraded too.
  assert.equal(runExitCode({ citiesBuilt: 1, citiesSkipped: 1, feeds: [row("fresh")] }), EXIT_DEGRADED);
});

test("a fresh feed days from its last date is DEGRADED unless it has weeks left", () => {
  const ending = (daysLeft) => ({
    citiesBuilt: 4,
    feeds: [row("fresh")],
    cityFailures: [],
    endingFeeds: [{ city: "montreal", feed: "rtl", coverageEnd: "20270103", daysLeft }],
  });
  assert.equal(settleRefreshRun(ending(11)).code, EXIT_OK);
  assert.equal(settleRefreshRun(ending(3)).code, EXIT_DEGRADED);
  assert.equal(settleRefreshRun(ending(-1)).code, EXIT_DEGRADED);
  assert.deepEqual(settleRefreshRun(ending(-1)).refreshFailures, [], "the city was refreshed; nothing failed");
  assert.match(summaryMarkdown(settleRefreshRun(ending(11)).report), /montreal\/rtl\*\* ends on 20270103 \(11 day\(s\) left\)/);
  assert.match(summaryMarkdown(settleRefreshRun(ending(-1)).report), /ended on 20270103 and no later publication/);
});

test("exit code: nothing built is FAILED", () => {
  assert.equal(runExitCode({ citiesBuilt: 0, citiesSkipped: 4, feeds: [row("failed")] }), EXIT_FAILED);
  assert.equal(runExitCode(null), EXIT_FAILED);
  assert.equal(runExitCode({ citiesBuilt: 0, citiesSkipped: 0, feeds: [] }), EXIT_FAILED);
});

test("a stale-edge no-op exits 0 and stays out of refreshFailures", () => {
  const stale = describeStaleEdgeSkip("quebec", { slug: "rtc", agencyHint: "RTC" }, "20261218", "20261219");
  assert.equal(stale.feed, "rtc");
  assert.equal(stale.agency, "RTC");
  assert.match(stale.message, /20261218/);
  assert.match(stale.message, /20261219/);
  assert.equal(
    JSON.stringify(stale),
    JSON.stringify(describeStaleEdgeSkip("quebec", { slug: "rtc", agencyHint: "RTC" }, "20261218", "20261219")),
  );

  const kept = settleRefreshRun({
    citiesBuilt: 3,
    feeds: [row("stale-edge", { city: "quebec", feed: "rtc" }), row("fresh", { city: "montreal", feed: "stm" })],
    cityFailures: [],
    staleEdges: [stale],
  });
  assert.equal(kept.code, EXIT_OK);
  assert.deepEqual(kept.refreshFailures, []);
  const payload = buildIndexPayload("t", [{ city: "quebec" }, { city: "montreal" }], kept.refreshFailures);
  assert.equal("refreshFailures" in payload, false);
  assert.equal(JSON.stringify(payload).includes("stale CDN"), false);

  // The only city in the run was skipped because the edge is older. The
  // committed atlas is already newer, so this is still a clean success.
  const quebecOnly = settleRefreshRun({
    citiesBuilt: 0,
    feeds: [row("stale-edge", { city: "quebec", feed: "rtc", message: stale.message })],
    cityFailures: [],
    staleEdges: [stale],
  });
  assert.equal(quebecOnly.code, EXIT_OK);
  assert.deepEqual(quebecOnly.refreshFailures, []);
  const md = summaryMarkdown(quebecOnly.report);
  assert.match(md, /stale CDN edge kept the newer atlas/);
  assert.match(md, /live 20261218 < committed 20261219/);
  assert.match(md, /stale-edge \(kept newer atlas\)/);
  assert.doesNotMatch(md, /DEGRADED|FAILED|refreshFailures/);
});

test("a real failure is recorded and a mixed batch stays non-zero", () => {
  const stale = describeStaleEdgeSkip("quebec", { slug: "rtc", agencyHint: "RTC" }, "20261218", "20261219");
  const real = describeRefreshFailure(
    "montreal",
    { slug: "stm", agencyHint: "STM", url: "https://www.stm.info/gtfs.zip" },
    "download failed: curl exit 22 (HTTP error response)",
  );

  const realOnly = settleRefreshRun({
    citiesBuilt: 2,
    feeds: [row("fresh"), row("failed", { city: "montreal", feed: "stm", message: real.message })],
    cityFailures: [real],
    staleEdges: [],
  });
  assert.equal(realOnly.code, EXIT_DEGRADED);
  assert.deepEqual(realOnly.refreshFailures, [real]);
  assert.deepEqual(buildIndexPayload("t", [{ city: "quebec" }], realOnly.refreshFailures).refreshFailures, [real]);

  const mixed = settleRefreshRun({
    citiesBuilt: 2,
    feeds: [
      row("stale-edge", { city: "quebec", feed: "rtc" }),
      row("failed", { city: "montreal", feed: "stm", message: real.message }),
      row("fresh", { city: "sherbrooke", feed: "sts" }),
    ],
    cityFailures: [real],
    staleEdges: [stale],
  });
  assert.equal(mixed.code, EXIT_DEGRADED);
  assert.notEqual(mixed.code, EXIT_OK);
  assert.deepEqual(mixed.refreshFailures.map((entry) => entry.city), ["montreal"]);
  assert.equal(mixed.staleEdges[0].city, "quebec");
  const mixedPayload = buildIndexPayload("t", [{ city: "sherbrooke" }, { city: "trois-rivieres" }], mixed.refreshFailures);
  assert.deepEqual(mixedPayload.refreshFailures, [real]);
  assert.equal(JSON.stringify(mixedPayload).includes("quebec"), false);
  const mixedMd = summaryMarkdown(mixed.report);
  assert.match(mixedMd, /DEGRADED/);
  assert.match(mixedMd, /stale CDN edge skipped \(not a failure\)/);
  assert.match(mixedMd, /\*\*montreal\*\* kept its previous atlas/);

  // Nothing rebuilt, but one city really failed: still a hard failure, and the
  // real error is the only refreshFailures entry. The stale edge is not one.
  const noneBuilt = settleRefreshRun({
    citiesBuilt: 0,
    feeds: [row("stale-edge"), row("failed")],
    cityFailures: [real],
    staleEdges: [stale],
  });
  assert.equal(noneBuilt.code, EXIT_FAILED);
  assert.deepEqual(noneBuilt.refreshFailures, [real]);
});

test("the summary names stale feeds and their data age", () => {
  const now = Date.parse("2026-09-27T12:00:00Z");
  const md = summaryMarkdown(
    {
      citiesBuilt: 1,
      citiesSkipped: 1,
      feeds: [
        row("fresh", { city: "quebec", feed: "rtc", fetchedAt: "2026-09-27T12:00:00Z" }),
        row("fallback", { city: "montreal", feed: "stm", fetchedAt: "2026-09-24T12:00:00Z", message: "download failed: curl exit 28 (timed out)" }),
        row("failed", { city: "sherbrooke", feed: "sts", message: "download failed: curl exit 7 (could not connect)" }),
      ],
      cityFailures: [{ city: "sherbrooke", message: "feed sts unavailable" }],
    },
    now,
  );
  assert.match(md, /DEGRADED/);
  assert.match(md, /\| montreal \| stm \| \*\*FALLBACK \(stale\)\*\* \| 3\.0 days \|/);
  assert.match(md, /\| sherbrooke \| sts \| \*\*FAILED\*\* \|/);
  assert.match(md, /\*\*sherbrooke\*\* kept its previous atlas/);
});
