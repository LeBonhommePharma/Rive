import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { describe, it, mock } from "node:test";
import { fetchJson, IDLE_TIMEOUT_MS, readJsonResponse } from "./client-http";

const encoder = new TextEncoder();
/** Real promise turns; only setTimeout is under the test's control. */
const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await setImmediate(); };

function stream() {
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ start(controller) { feed = controller; }, cancel() { cancelled = true; } });
  return {
    body,
    send: (text: string) => feed.enqueue(encoder.encode(text)),
    end: () => feed.close(),
    get cancelled() { return cancelled; },
  };
}

function watch<T>(promise: Promise<T>) {
  const state: { value?: T; error?: Error } = {};
  promise.then((value) => { state.value = value; }, (error: Error) => { state.error = error; });
  return state;
}

function fakeFetch(respond: (signal: AbortSignal) => Promise<Response>): AbortSignal[] {
  const signals: AbortSignal[] = [];
  mock.method(globalThis, "fetch", (_url: string, init: { signal: AbortSignal }) => {
    signals.push(init.signal);
    return respond(init.signal);
  });
  return signals;
}

describe("client JSON requests", () => {
  it("never cuts off a download that keeps moving, however long it takes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const source = stream();
    const state = watch(readJsonResponse<{ parts: number[] }>(new Response(source.body)));
    source.send('{"parts":[0');
    for (let part = 1; part <= 20; part += 1) {
      await settle();
      t.mock.timers.tick(IDLE_TIMEOUT_MS - 1);
      source.send(`,${part}`);
    }
    source.send("]}");
    source.end();
    await settle();
    assert.equal(state.error, undefined);
    assert.equal(state.value?.parts.length, 21);
  });

  it("gives up in French when the server never answers, and aborts the request", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => mock.restoreAll());
    const signals = fakeFetch((signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    }));
    const state = watch(fetchJson("/api/cities"));
    await settle();
    t.mock.timers.tick(IDLE_TIMEOUT_MS - 1);
    await settle();
    assert.deepEqual(state, {}, "still waiting");
    t.mock.timers.tick(1);
    await settle();
    assert.match(state.error?.message ?? "", /ne répond plus/);
    assert.equal(signals[0].aborted, true);
  });

  it("gives up when a body stops half way, and releases it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const source = stream();
    const state = watch(readJsonResponse(new Response(source.body)));
    source.send('{"itineraries":[');
    await settle();
    t.mock.timers.tick(IDLE_TIMEOUT_MS);
    await settle();
    assert.match(state.error?.message ?? "", /ne répond plus/);
    assert.equal(source.cancelled, true);
  });

  it("shows the server's own words for a refusal", async () => {
    await assert.rejects(
      readJsonResponse(Response.json({ error: "Trop de requêtes." }, { status: 429 })),
      { message: "Trop de requêtes." },
    );
  });

  it("names the status when a refusal has nothing usable to say", async () => {
    const bodies = ["<html><h1>502 Bad Gateway</h1></html>", "", "null", "[]", '{"error":{"code":1}}', '{"error":"  "}',
      JSON.stringify({ error: "x", padding: "y".repeat(64 * 1024) })];
    for (const body of bodies) {
      await assert.rejects(readJsonResponse(new Response(body, { status: 502 })), (error: Error) => {
        assert.match(error.message, /erreur \(HTTP 502\)/, body.slice(0, 40));
        assert.doesNotMatch(error.message, /Gateway/);
        return true;
      });
    }
  });

  it("bounds what a refusal can put on screen", async () => {
    await assert.rejects(readJsonResponse(Response.json({ error: "é".repeat(5_000) }, { status: 400 })), (error: Error) => {
      assert.ok(error.message.length <= 200, `${error.message.length} characters`);
      return true;
    });
  });

  it("puts a network failure and an unreadable answer in French, and leaves an abort alone", async () => {
    await assert.rejects(readJsonResponse(Promise.reject(new TypeError("Failed to fetch"))), /Connexion impossible/);
    await assert.rejects(readJsonResponse(new Response("not json")), { message: "Réponse illisible." });
    const aborted = new DOMException("The operation was aborted.", "AbortError");
    await assert.rejects(readJsonResponse(Promise.reject(aborted)), (error) => error === aborted);
  });

  it("refuses an oversized body, announced or not", async () => {
    const oversized = JSON.stringify("z".repeat(2_000));
    await assert.rejects(readJsonResponse(new Response(oversized), 1_000), /trop volumineuse/);
    const announced = new Response(oversized, { headers: { "content-length": String(oversized.length) } });
    await assert.rejects(readJsonResponse(announced, 1_000), /trop volumineuse/);
    assert.equal(await readJsonResponse(new Response(oversized), 4_000), "z".repeat(2_000));
  });

  it("never gives up on a request that has already settled", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let gaveUp = 0;
    const onIdle = () => { gaveUp += 1; };
    await readJsonResponse(Response.json({ ok: true }), undefined, { onIdle });
    await assert.rejects(readJsonResponse(new Response("no", { status: 500 }), undefined, { onIdle }));
    t.mock.timers.tick(10 * IDLE_TIMEOUT_MS);
    assert.equal(gaveUp, 0);
  });
});
