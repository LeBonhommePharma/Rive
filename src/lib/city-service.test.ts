import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { Atlas } from "./atlas/types";
import {
  assertCoverageIncludesToday,
  coverageEndYyyymmdd,
  coveredThrough,
  endingFeeds,
  montrealYyyymmdd,
  publicationInForce,
} from "../../scripts/gtfs-coverage.mjs";
import { daysUntilService, networkOf } from "./schedule-testkit";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function shippedCities(): string[] {
  const index = JSON.parse(readFileSync(join(root, "public", "data", "index.json"), "utf8")) as {
    cities?: Array<{ city?: unknown }>;
  };
  return Array.isArray(index.cities)
    ? index.cities.map((row) => row.city).filter((city): city is string => typeof city === "string" && city.length > 0)
    : [];
}

describe("GTFS coverage helper", () => {
  it("throws when coverage ended yesterday and accepts a feed that still covers tomorrow", () => {
    const today = montrealYyyymmdd();
    const y = Number(today.slice(0, 4));
    const m = Number(today.slice(4, 6));
    const d = Number(today.slice(6, 8));
    const yesterday = montrealYyyymmdd(new Date(Date.UTC(y, m - 1, d - 1, 16, 0, 0)));
    const tomorrow = montrealYyyymmdd(new Date(Date.UTC(y, m - 1, d + 1, 16, 0, 0)));
    assert.notEqual(yesterday, today);
    assert.notEqual(tomorrow, today);
    assert.throws(() => assertCoverageIncludesToday(yesterday, today), /before today/);
    assert.doesNotThrow(() => assertCoverageIncludesToday(tomorrow, today));
    assert.equal(
      coverageEndYyyymmdd({
        calendar: [{ end: yesterday }],
        exceptions: [{ date: tomorrow }],
        meta: { end: yesterday },
      }),
      tomorrow,
    );
  });
});

describe("feeds about to run out", () => {
  const today = "20261223";
  const rows = [
    { city: "montreal", feed: "stm", coverageEnd: "20270321" },
    { city: "montreal", feed: "rtl", coverageEnd: "20270103" },
    { city: "trois-rivieres", feed: "sttr", coverageEnd: "20261226" },
  ];

  it("names the second agency of a city whose first one runs for months", () => {
    assert.deepEqual(endingFeeds(rows, today), [
      { city: "montreal", feed: "rtl", coverageEnd: "20270103", daysLeft: 11 },
      { city: "trois-rivieres", feed: "sttr", coverageEnd: "20261226", daysLeft: 3 },
    ]);
  });

  it("counts a next publication for exactly the days it covers", () => {
    const autumn = { start: "20260824", end: "20270103" };
    const winter = { start: "20270104", end: "20270404" };
    const late = { start: "20270111", end: "20270404" };
    const warn = (publications: Array<{ start: string; end: string }>, day: string) => {
      const { end, resumes } = coveredThrough(publications, day);
      return endingFeeds([{ city: "montreal", feed: "rtl", coverageEnd: end, resumes }], day);
    };
    assert.deepEqual(warn([autumn, winter], today), [], "the winter file takes over the next morning");
    assert.deepEqual(warn([autumn, late], today), [
      { city: "montreal", feed: "rtl", coverageEnd: "20270103", daysLeft: 11, resumes: "20270111" },
    ], "a week without buses is still a week without buses");
    assert.deepEqual(warn([autumn, winter], "20270406"), [
      { city: "montreal", feed: "rtl", coverageEnd: "20270404", daysLeft: -2 },
    ], "and it is loud again when that one ends");
  });

  it("takes the publication in force from the files' own dates", () => {
    const [autumn, winter] = [{ start: "20260824", end: "20270110" }, { start: "20270104", end: "20270404" }];
    const on = (day: string) => publicationInForce([winter, autumn], day);
    assert.equal(on("20270103"), autumn);
    assert.equal(on("20270104"), winter, "from its first day, though the old file runs on");
    assert.equal(on("20260101"), autumn, "before either, the first to come");
    assert.equal(publicationInForce([], "20270104"), undefined);
  });
});

describe("shipped city service for now", () => {
  const now = new Date();
  for (const city of shippedCities()) {
    // "Today" alone would turn Christmas into a failure: Sherbrooke and
    // Trois-Rivières publish 25 December and 1 January with no buses at all.
    // An expired atlas has nothing on any of these days and still fails.
    it(`${city} runs service today or within three days`, () => {
      const atlas = JSON.parse(readFileSync(join(root, "public", "data", city, "atlas.json"), "utf8")) as Atlas;
      assert.notEqual(
        daysUntilService(networkOf(atlas, {}), now),
        null,
        `${city} has no service from ${now.toISOString()} on (coverage end ${coverageEndYyyymmdd(atlas)})`,
      );
    });
  }
});
