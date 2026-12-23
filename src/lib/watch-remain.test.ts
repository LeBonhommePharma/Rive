import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { livePulseFromTransit } from "./live-pulse";
import { remainMinutes, watchPulseFromPayload } from "./watch-remain";

const at = (clock: string) => new Date(`2026-12-23T${clock}-05:00`);

describe("minutes to the next depart", () => {
  it("a bus that has left is gone, however long ago, not tomorrow's", () => {
    // 08:00 seen from 08:01, 09:30, 09:31 and 23:59. The third used to read 22 h 29.
    for (const now of [481, 570, 571, 1439]) assert.equal(remainMinutes([480], now), null, `at minute ${now}`);
    assert.equal(remainMinutes([480, 600], 571), 29);
    assert.equal(livePulseFromTransit({ route: "801", departs: [480] }, 571).action, "end");
  });

  it("counts to a trip past midnight as the planner writes it", () => {
    assert.equal(remainMinutes([1450], 1430), 20);
  });

  it("counts between instants in the clock minutes on screen", () => {
    const departs = [at("16:00:00").getTime()];
    assert.equal(remainMinutes(departs, at("15:50:00")), 10);
    assert.equal(remainMinutes(departs, at("15:59:59")), 1);
    assert.equal(remainMinutes(departs, at("16:00:30")), 0);
    assert.equal(remainMinutes(departs, at("16:01:00")), null);
  });

  it("keeps instants right across midnight and through a saved pulse", () => {
    const depart = new Date("2026-12-24T00:10:00-05:00").getTime();
    const pulse = watchPulseFromPayload({ s: "Youville", r: "801", m: String(depart) });
    assert.equal(remainMinutes(pulse?.departs, at("23:50:00")), 20);
    assert.equal(remainMinutes(pulse?.departs, new Date("2026-12-24T00:05:00-05:00")), 5);
    assert.equal(remainMinutes(pulse?.departs, new Date("2026-12-24T09:00:00-05:00")), null);
    const live = livePulseFromTransit({ route: "801", departs: [depart] }, at("23:50:00"));
    assert.equal(live.action === "start" && live.remain, 20);
  });

  it("stays idle on garbage in either scale", () => {
    for (const now of [950, at("16:00:00")]) {
      for (const departs of [[], undefined, ["nope"], [null], [Number.NaN]]) assert.equal(remainMinutes(departs, now), null);
    }
    assert.equal(remainMinutes([960], Number.NaN), null);
    assert.equal(remainMinutes([960], new Date("nope")), null);
  });
});
