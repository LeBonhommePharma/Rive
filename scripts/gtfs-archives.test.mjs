// Part of `npm test`, and of the refresh workflow's own check before an ingest.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ARCHIVES_PREFIX, PARTIAL_PREFIX, listArchives, saveFamily } from "./gtfs-archives.mjs";
import { loadCatalogFromFile, regionsFromCatalog } from "./gtfs-catalog.mjs";

const SCRIPT = fileURLToPath(new URL("./gtfs-archives.mjs", import.meta.url));
const FEEDS = ["stm.zip", "stl.zip", "rtl.zip"];
/** { "stm.zip": "old", … } for the names given. */
const set = (state, ...names) => Object.fromEntries(names.map((name) => [name, state]));
const decide = (input) => saveFamily({ expected: FEEDS, matchedKey: "", ...input });

test("a healthy refresh saves the full set, whatever was restored", () => {
  for (const restored of [{}, set("old", "stm.zip"), set("old", ...FEEDS), null]) {
    assert.equal(decide({ restored, present: set("new", ...FEEDS), matchedKey: "gtfs-archives-1-1" }), ARCHIVES_PREFIX);
  }
});

test("a run that restored nothing and missed a feed cannot shadow the entry that has it", () => {
  // The restore failed or missed, and RTL answered 403: the old workflow saved this over the last good RTL archive.
  assert.equal(decide({ restored: {}, present: set("new", "stm.zip", "stl.zip") }), PARTIAL_PREFIX);
  assert.ok(!PARTIAL_PREFIX.startsWith(ARCHIVES_PREFIX) && !ARCHIVES_PREFIX.startsWith(PARTIAL_PREFIX));
});

test("a dead feed keeps its last good archive while the others move on", () => {
  const restored = set("old", ...FEEDS);
  const present = { ...restored, "stm.zip": "new" };
  assert.equal(decide({ restored, present, matchedKey: "gtfs-archives-1-1" }), ARCHIVES_PREFIX);
});

test("a feed registered while it is down does not demote the entry", () => {
  const restored = set("old", "stm.zip", "stl.zip");
  const present = set("new", "stm.zip", "stl.zip");
  assert.equal(decide({ restored, present, matchedKey: "gtfs-archives-1-1" }), ARCHIVES_PREFIX);
});

test("a partial entry stays partial until every feed is there", () => {
  const restored = set("old", "stm.zip");
  const matchedKey = "gtfs-partial-1-1";
  assert.equal(decide({ restored, present: set("new", "stm.zip", "stl.zip"), matchedKey }), PARTIAL_PREFIX);
  assert.equal(decide({ restored, present: set("new", ...FEEDS), matchedKey }), ARCHIVES_PREFIX);
});

test("nothing is saved when it is empty, unchanged, or short of what was restored", () => {
  const restored = set("old", ...FEEDS);
  const matchedKey = "gtfs-archives-1-1";
  assert.equal(decide({ restored: {}, present: {} }), "");
  assert.equal(decide({ restored, present: {}, matchedKey }), "");
  assert.equal(decide({ restored, present: restored, matchedKey }), "");
  assert.equal(decide({ restored, present: set("new", "stm.zip", "stl.zip"), matchedKey }), "");
  assert.equal(decide({ restored: null, present: set("new", "stm.zip"), matchedKey }), "", "no snapshot proves nothing");
  assert.equal(decide({ restored: {}, present: set("new", "stm.zip"), matchedKey }), PARTIAL_PREFIX, "an entry that unpacked to nothing");
});

test("an archive whose address was dropped from the registry holds nothing back", () => {
  const restored = set("old", "gone.zip", ...FEEDS);
  assert.equal(decide({ restored, present: set("new", ...FEEDS), matchedKey: "gtfs-archives-1-1" }), ARCHIVES_PREFIX);
});

test("the command line sees new downloads, and ignores half-finished ones", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rive-archives-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const snapshot = join(dir, "restored.json");
  const run = (command, env = {}) =>
    execFileSync(process.execPath, [SCRIPT, command, snapshot], {
      encoding: "utf8",
      env: { ...process.env, GTFS_ARCHIVE_DIR: dir, GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "2", MATCHED_KEY: "", ...env },
    }).trim();
  const registered = regionsFromCatalog(loadCatalogFromFile(fileURLToPath(new URL("../src/lib/registry.json", import.meta.url))))
    .flatMap((region) => region.feeds.flatMap((feed) => feed.publications.map((publication) => publication.zip)));
  const download = (name) => writeFileSync(join(dir, name), "zip");

  run("snapshot");
  assert.equal(run("key"), "");
  download("stm.zip.part");
  assert.equal(run("key"), "", "a download that was cut short is not an archive");
  download(registered[0]);
  assert.deepEqual(Object.keys(listArchives(dir)), [registered[0]]);
  assert.equal(run("key"), "gtfs-partial-77-2");
  registered.forEach(download);
  assert.equal(run("key"), "gtfs-archives-77-2");
  run("snapshot");
  assert.equal(run("key", { MATCHED_KEY: "gtfs-archives-77-2" }), "", "unchanged");
});
