import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { POST, PUT } from "@/app/api/probe/route";
import type { Atlas } from "./atlas/types";
import { decodePolyline } from "./geo";
import { PROBE_MAX_AGE_MS } from "./probe";

const MINUTE_MS = 60_000;
const atlas = JSON.parse(readFileSync(join(process.cwd(), "public", "data", "montreal", "atlas.json"), "utf8")) as Atlas;
const route = atlas.routes.find((item) => decodePolyline(item.dirs[0]?.line || "").length >= 8)!;
const [lon, lat] = decodePolyline(route.dirs[0].line)[1];

type Reply = { status: number; cookie: string; body: Record<string, unknown> };

async function send(handler: typeof POST, address: string, cookie: string, body: unknown): Promise<Reply> {
  const headers: Record<string, string> = { "content-type": "application/json", "x-forwarded-for": address };
  if (cookie) headers.cookie = cookie;
  const method = handler === POST ? "POST" : "PUT";
  const res = await handler(new Request("http://rive.test/api/probe", { method, headers, body: JSON.stringify(body) }));
  return {
    status: res.status,
    cookie: res.headers.get("set-cookie")?.split(";", 1)[0] ?? "",
    body: (await res.json()) as Record<string, unknown>,
  };
}
const post = (address: string, cookie = "", sample: Record<string, unknown> = {}) =>
  send(POST, address, cookie, { lon, lat, routeId: route.id, ...sample });
const fuse = (address: string, cookie: string) => send(PUT, address, cookie, { city: "montreal", routeId: route.id });

describe("probe sessions", () => {
  it("a caller minting sessions is refused, and evicts nobody", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const rider = await post("203.0.113.1");
    assert.equal(rider.status, 200);
    assert.match(rider.cookie, /^rive_probe=/);

    // One address, a new session each time, for longer than it took to fill the old table.
    let opened = 0;
    let refused = 0;
    for (let i = 0; i < 700; i += 1) {
      if (i % 100 === 99) t.mock.timers.tick(MINUTE_MS);
      const reply = await post("203.0.113.66");
      if (reply.status === 200) opened += 1;
      else {
        assert.equal(reply.status, 429);
        assert.equal(reply.cookie, "");
        refused += 1;
      }
    }
    assert.ok(opened > 0 && opened < 50, `opened ${opened}`);
    assert.equal(opened + refused, 700);

    assert.equal((await fuse("203.0.113.1", rider.cookie)).status, 200, "the rider's session must survive");
    assert.equal((await post("203.0.113.2")).status, 200, "a newcomer must still get a session");
  });

  it("a caller cannot hoard the table by keeping its old sessions warm", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60 * MINUTE_MS });
    const held: string[] = [];
    for (let round = 0; round < 12; round += 1) {
      for (let i = 0; i < 40; i += 1) {
        const reply = await post("203.0.113.67");
        if (reply.status === 200) held.push(reply.cookie);
      }
      t.mock.timers.tick(6 * MINUTE_MS);
      for (const cookie of held) await fuse("203.0.113.67", cookie);
    }
    let alive = 0;
    for (const cookie of held) if ((await fuse("203.0.113.67", cookie)).status === 200) alive += 1;
    assert.ok(alive > 0 && alive < 50, `one address holds ${alive} live sessions`);
  });

  it("an unknown cookie opens a session under a token of our own", async () => {
    const forged = `rive_probe=${"f".repeat(43)}`;
    const reply = await post("203.0.113.3", forged);
    assert.equal(reply.status, 200);
    assert.notEqual(reply.cookie, forged);
    assert.equal((await fuse("203.0.113.3", forged)).status, 401);
  });

  it("a refused sample opens no session", async () => {
    const reply = await post("203.0.113.4", "", { lon: 2.35, lat: 48.85 });
    assert.deepEqual([reply.status, reply.cookie, reply.body.accepted, reply.body.count], [200, "", false, 0]);
  });

  it("says a sample was accepted when an older one expires in the same request", async (t) => {
    const start = Date.now() + 180 * MINUTE_MS;
    t.mock.timers.enable({ apis: ["Date"], now: start });
    const first = await post("203.0.113.5", "", { at: start });
    t.mock.timers.tick(PROBE_MAX_AGE_MS + 1_000);
    const second = await post("203.0.113.5", first.cookie, { at: Date.now() });
    assert.deepEqual([second.body.accepted, second.body.count], [true, 1]);
  });

  it("keeps the samples of a phone whose clock runs a few seconds ahead", async () => {
    const reply = await post("203.0.113.6", "", { at: Date.now() + 5_000 });
    assert.deepEqual([reply.body.accepted, reply.body.count], [true, 1]);
  });
});
