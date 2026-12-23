import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { Atlas } from "./atlas/types";
import { daysUntilService } from "./services";
import {
  assertCoverageIncludesToday,
  coverageEndYyyymmdd,
  endingFeeds,
  montrealYyyymmdd,
} from "../../scripts/gtfs-coverage.mjs";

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

  it("is quiet once the next publication is registered, and loud again when that one ends", () => {
    const registered = rows.map((row) => (row.feed === "stm" ? row : { ...row, successorFrom: "20270104" }));
    assert.deepEqual(endingFeeds(registered, today), []);
    assert.deepEqual(endingFeeds([{ city: "montreal", feed: "rtl", coverageEnd: "20270404" }], "20270406"), [
      { city: "montreal", feed: "rtl", coverageEnd: "20270404", daysLeft: -2 },
    ]);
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
        daysUntilService(atlas, now),
        null,
        `${city} has no service from ${now.toISOString()} on (coverage end ${coverageEndYyyymmdd(atlas)})`,
      );
    });
  }
});
