import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fixture } from "./swift-fixture.mjs";

test("the Swift app is held to what schedule.js answers now", () => {
  for (const [name, text] of Object.entries(fixture())) {
    const committed = readFileSync(new URL(`../native/RiveKit/Fixtures/${name}`, import.meta.url), "utf8");
    assert.ok(committed === text, `${name} is out of date: run node scripts/swift-fixture.mjs, then scripts/swift-test on a Mac`);
  }
});
