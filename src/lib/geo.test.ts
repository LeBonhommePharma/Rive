import assert from "node:assert/strict";
import { it } from "node:test";
import vm from "node:vm";
import { appPage } from "./app-page-testkit";
import { formatMeters } from "./geo";

it("writes a distance the way the published page does", async () => {
  assert.equal(formatMeters(2_800), "2.8 km");
  assert.equal(formatMeters(59.34), "59 m");
  const page = vm.runInContext("formatMeters", await appPage()) as typeof formatMeters;
  const samples = [Number.NaN, Number.POSITIVE_INFINITY, 0, 0.4, 949.4, 949.9, 950, 999.9, 12_345.6, 200_000];
  for (let meters = 1; meters < 5_000; meters += 7.3) samples.push(meters);
  for (const meters of samples) assert.equal(formatMeters(meters), page(meters), String(meters));
});
