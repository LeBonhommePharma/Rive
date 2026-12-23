// Part of `npm test`, and of the refresh workflow's own check before an ingest.
// Every repository here is a throwaway one in the temp directory.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pushAtlas } from "./push-atlas.mjs";

// The caller's own git settings must not reach these repositories, nor a hook's GIT_DIR.
for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" });

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const ATLAS = "public/data/quebec/atlas.json";

/** origin, a runner's shallow checkout as actions/checkout makes it, and somebody else's clone. */
function world(t) {
  const root = mkdtempSync(join(tmpdir(), "rive-push-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [origin, runner, other] = ["origin.git", "runner", "other"].map((name) => join(root, name));
  const write = (repo, path, text) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, other);
  git(other, "config", "user.name", "Somebody");
  git(other, "config", "user.email", "somebody@rive.test");
  const land = (path, text) => {
    write(other, path, text);
    git(other, "add", "-A");
    git(other, "commit", "--quiet", "-m", `Change ${path}`);
    git(other, "push", "--quiet", "origin", "HEAD:main");
  };
  git(other, "checkout", "--quiet", "-B", "main");
  for (const n of [1, 2, 3]) land("README.md", `read me ${n}`);
  land(ATLAS, "old atlas");
  git(root, "clone", "--quiet", "--depth", "2", pathToFileURL(origin).href, runner);
  return {
    runner, other, write, land,
    onMain: (path) => git(origin, "show", `main:${path}`),
    subjects: () => git(origin, "log", "--format=%s", "main").split("\n"),
    /** Runs on the runner before each push reaches origin: the moment a race happens. */
    beforePush(script) {
      const hook = join(runner, ".git", "hooks", "pre-push");
      mkdirSync(dirname(hook), { recursive: true });
      writeFileSync(hook, `#!/bin/sh\nset -e\n${script}\n`);
      chmodSync(hook, 0o755);
    },
  };
}
const somebodyLands = (other, path) =>
  `cd '${other}' && git pull --quiet origin main && date +%N >> '${path}' && git add -A && git commit --quiet -m 'Race' && git push --quiet origin HEAD:main`;

test("unchanged data makes no commit", async (t) => {
  const w = world(t);
  const before = w.subjects();
  assert.equal(await pushAtlas({ cwd: w.runner }), false);
  assert.deepEqual(w.subjects(), before);
});

test("changed data lands as one commit of public/data alone, a new city's files included", async (t) => {
  const w = world(t);
  w.write(w.runner, ATLAS, "new atlas");
  w.write(w.runner, "public/data/gatineau/atlas.json", "a city main has never had");
  w.write(w.runner, "README.md", "a stray edit");
  assert.equal(await pushAtlas({ cwd: w.runner }), true);
  assert.equal(w.onMain(ATLAS), "new atlas");
  assert.equal(w.onMain("public/data/gatineau/atlas.json"), "a city main has never had");
  assert.equal(w.onMain("README.md"), "read me 3");
  assert.equal(w.subjects()[0], "Refresh official GTFS data");
  assert.equal(git(w.runner, "log", "-1", "--format=%an"), "github-actions[bot]");
});

test("a push that left the data alone during the ingest does not cost the refresh", async (t) => {
  const w = world(t);
  w.land("src/app.ts", "somebody's work");
  w.write(w.runner, ATLAS, "new atlas");
  w.write(w.runner, "README.md", "a stray edit must not block the rebase");
  assert.equal(await pushAtlas({ cwd: w.runner }), true);
  assert.equal(w.onMain(ATLAS), "new atlas");
  assert.equal(w.onMain("src/app.ts"), "somebody's work");
  assert.deepEqual(w.subjects().slice(0, 2), ["Refresh official GTFS data", "Change src/app.ts"]);
});

test("another push landing during the retry is caught up with too", async (t) => {
  const w = world(t);
  const once = join(w.other, "..", "raced-twice");
  w.write(w.runner, ATLAS, "new atlas");
  w.beforePush(`[ "$(cat '${once}' 2>/dev/null | wc -l)" -ge 2 ] && exit 0\necho raced >> '${once}'\n${somebodyLands(w.other, "notes.txt")}`);
  assert.equal(await pushAtlas({ cwd: w.runner }), true);
  assert.equal(w.onMain(ATLAS), "new atlas");
  assert.deepEqual(w.subjects().slice(0, 3), ["Refresh official GTFS data", "Race", "Race"]);
});

test("data changed on main meanwhile is never overwritten", async (t) => {
  const w = world(t);
  w.land(ATLAS, "somebody's atlas");
  w.write(w.runner, ATLAS, "new atlas");
  await assert.rejects(pushAtlas({ cwd: w.runner }), /main changed public\/data while this refresh was running.*quebec\/atlas\.json/);
  assert.equal(w.onMain(ATLAS), "somebody's atlas");
});

test("even in another city's file, where git itself would see no conflict", async (t) => {
  const w = world(t);
  w.land("public/data/montreal/atlas.json", "somebody's atlas");
  w.write(w.runner, ATLAS, "new atlas");
  await assert.rejects(pushAtlas({ cwd: w.runner }), /montreal\/atlas\.json/);
  assert.equal(w.onMain(ATLAS), "old atlas");
});

test("the retries are bounded, and the refusal is quoted", async (t) => {
  const w = world(t);
  w.write(w.runner, ATLAS, "new atlas");
  w.beforePush("echo 'remote says no' >&2; exit 1");
  await assert.rejects(pushAtlas({ cwd: w.runner, delayMs: 0 }), /refused the refreshed data 5 times.*remote says no/s);
  assert.equal(w.onMain(ATLAS), "old atlas");
});

test("a push that landed although git reported a failure counts as landed", async (t) => {
  const w = world(t);
  w.write(w.runner, ATLAS, "new atlas");
  // Deliver the commit by another road, then fail, as a connection lost after the server took it.
  w.beforePush("git push --quiet --no-verify origin HEAD:main; exit 1");
  assert.equal(await pushAtlas({ cwd: w.runner, delayMs: 0 }), true);
  assert.equal(w.onMain(ATLAS), "new atlas");
});

test("the command line answers for $GITHUB_OUTPUT, and fails the job with an annotation", (t) => {
  const w = world(t);
  const run = () => spawnSync(process.execPath, [fileURLToPath(new URL("./push-atlas.mjs", import.meta.url))], { cwd: w.runner, encoding: "utf8" });
  assert.deepEqual([run().status, run().stdout], [0, "changed=false\n"]);
  w.write(w.runner, ATLAS, "new atlas");
  const pushed = run();
  assert.deepEqual([pushed.status, pushed.stdout], [0, "changed=true\n"]);
  w.write(w.runner, ATLAS, "newer atlas");
  git(w.other, "pull", "--quiet", "origin", "main");
  w.land(ATLAS, "somebody's atlas");
  const refused = run();
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /^::error title=Refreshed data not pushed::.*$/m);
});
