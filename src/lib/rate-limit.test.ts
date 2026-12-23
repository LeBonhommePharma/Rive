import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { allowRateLimit, requestRateLimitKey } from "./http";

const WINDOW_MS = 60_000;
let scopes = 0;
/** Buckets are module state, so every test counts in a scope of its own. */
const freshScope = () => `rate-test-${++scopes}`;
const from = (headers: Record<string, string>) => new Request("http://rive.test/api/plan", { headers });
const keyFor = (headers: Record<string, string>) => requestRateLimitKey(from(headers), "plan");

describe("rate-limit identity", () => {
  it("does not let a caller mint a fresh bucket with a random cookie", () => {
    const keys = new Set(
      Array.from({ length: 50 }, (_, i) => keyFor({ "x-forwarded-for": "203.0.113.7", cookie: `rive_probe=${"a".repeat(32)}${i}` })),
    );
    assert.deepEqual([...keys], ["plan:203.0.113.7"]);
  });

  it("reads the address our own proxy appended, not the ones the client sent", () => {
    for (const forged of ["198.51.100.1", "198.51.100.1, 198.51.100.2", "not-an-address", ""]) {
      assert.equal(keyFor({ "x-forwarded-for": `${forged}, 203.0.113.7` }), "plan:203.0.113.7", forged);
    }
    assert.equal(
      keyFor({ "x-forwarded-for": "203.0.113.7", "cf-connecting-ip": "198.51.100.9", "x-real-ip": "198.51.100.8" }),
      "plan:203.0.113.7",
      "a header the proxy did not write must not outrank the one it did",
    );
  });

  it("skips our own private hops, and still tells private clients apart", () => {
    assert.equal(keyFor({ "x-forwarded-for": "198.51.100.1, 203.0.113.7, 10.0.0.4, 127.0.0.1" }), "plan:203.0.113.7");
    assert.equal(keyFor({ "x-forwarded-for": "2001:db8::7, ::1" }), "plan:2001:db8:0:0::/64");
    assert.notEqual(keyFor({ "x-forwarded-for": "192.168.1.5" }), keyFor({ "x-forwarded-for": "192.168.1.6" }));
  });

  it("gives one IPv6 subscriber one bucket, however many addresses they rotate through", () => {
    const keys = new Set(["2001:db8:1:2::1", "2001:DB8:1:2:ffff::9", "2001:db8:1:2:a:b:c:d", "[2001:db8:1:2::3]:4711"]
      .map((address) => keyFor({ "x-forwarded-for": address })));
    assert.deepEqual([...keys], ["plan:2001:db8:1:2::/64"]);
    assert.notEqual(keyFor({ "x-forwarded-for": "2001:db8:1:3::1" }), "plan:2001:db8:1:2::/64");
  });

  it("spells the same IPv4 client one way", () => {
    for (const spelled of ["203.0.113.7", " 203.0.113.7 ", "203.0.113.7:55012", "::ffff:203.0.113.7", "::ffff:cb00:7107"]) {
      assert.equal(keyFor({ "x-forwarded-for": spelled }), "plan:203.0.113.7", spelled);
    }
  });

  it("puts anything that is not an address in one shared, short key", () => {
    for (const junk of ["x".repeat(8_000), "fe80::1%random-zone", "010.0.0.1", "1.2.3", "'; drop"]) {
      assert.equal(keyFor({ "x-forwarded-for": junk, "x-real-ip": junk, "cf-connecting-ip": junk }), "plan:anonymous", junk.slice(0, 24));
    }
    assert.equal(keyFor({}), "plan:anonymous");
    assert.equal(keyFor({ "x-real-ip": "203.0.113.8" }), "plan:203.0.113.8");
    assert.equal(keyFor({ "cf-connecting-ip": "203.0.113.9" }), "plan:203.0.113.9");
  });
});

describe("rate-limit buckets", () => {
  it("limits one key and opens again when its window has passed", () => {
    const key = `${freshScope()}:a`;
    for (let i = 0; i < 3; i += 1) assert.equal(allowRateLimit(key, 3, WINDOW_MS, 1_000), true);
    assert.equal(allowRateLimit(key, 3, WINDOW_MS, 1_000 + WINDOW_MS - 1), false);
    assert.equal(allowRateLimit(key, 3, WINDOW_MS, 1_000 + WINDOW_MS), true);
  });

  it("a flood of new keys cannot give a limited client a fresh allowance", () => {
    const scope = freshScope();
    const limited = `${scope}:victim-of-its-own-traffic`;
    while (allowRateLimit(limited, 200, WINDOW_MS, 0));
    // More distinct keys than the old table held: evicting the oldest bucket used to reset it.
    for (let i = 0; i < 5_000; i += 1) allowRateLimit(`${scope}:flood-${i}`, 200, WINDOW_MS, 1);
    assert.equal(allowRateLimit(limited, 200, WINDOW_MS, 2), false);
  });

  it("caps what invented addresses can get out of one scope, and leaves the other scopes alone", () => {
    const scope = freshScope();
    let served = 0;
    for (let i = 0; i < 10_000; i += 1) if (allowRateLimit(`${scope}:spoof-${i}`, 10, WINDOW_MS, 0)) served += 1;
    assert.ok(served >= 10 && served < 1_000, `served ${served}`);
    assert.equal(allowRateLimit(`${freshScope()}:rider`, 10, WINDOW_MS, 0), true);
    assert.equal(allowRateLimit(`${scope}:rider`, 10, WINDOW_MS, WINDOW_MS), true, "the ceiling must lift with its window");
  });

  it("refused requests do not spend the allowance everybody shares", () => {
    const scope = freshScope();
    for (let i = 0; i < 10_000; i += 1) allowRateLimit(`${scope}:greedy`, 10, WINDOW_MS, 0);
    assert.equal(allowRateLimit(`${scope}:rider`, 10, WINDOW_MS, 0), true);
  });

  it("keeps a client limited across the end of the scope's own window", () => {
    const scope = freshScope();
    allowRateLimit(`${scope}:first`, 2, WINDOW_MS, 0);
    const late = `${scope}:late`;
    assert.equal(allowRateLimit(late, 2, WINDOW_MS, WINDOW_MS - 1), true);
    assert.equal(allowRateLimit(late, 2, WINDOW_MS, WINDOW_MS - 1), true);
    assert.equal(allowRateLimit(late, 2, WINDOW_MS, WINDOW_MS + 1), false);
  });
});
