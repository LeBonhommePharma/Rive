// What the workflow files promise, checked without running them on GitHub.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const FILES = readdirSync(DIR).filter((name) => /\.ya?ml$/.test(name));
const read = (name) => readFileSync(join(DIR, name), "utf8");

/** One named step, as text. */
function step(file, name) {
  const block = read(file).split(/^(?= {6}- )/m).find((part) => part.startsWith(`      - name: ${name}\n`));
  assert.ok(block, `${file} has no step "${name}"`);
  return block;
}

/** The shell script of a `run: |` step. */
function script(file, name) {
  const lines = step(file, name).split("\n");
  const body = lines.slice(lines.indexOf("        run: |") + 1);
  const end = body.findIndex((line) => line.trim() && !line.startsWith(" ".repeat(10)));
  return (end < 0 ? body : body.slice(0, end)).map((line) => line.slice(10)).join("\n");
}

test("every action is pinned to a commit, with its version beside it", () => {
  let seen = 0;
  for (const file of FILES) {
    for (const [, action] of read(file).matchAll(/^\s*(?:- )?uses: (.+)$/gm)) {
      assert.match(action, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/, `${file}: ${action}`);
      seen += 1;
    }
  }
  assert.ok(seen > 0);
});

test("every job has a deadline", () => {
  for (const file of FILES) {
    const jobs = read(file).split(/^jobs:$/m)[1].split(/^(?= {2}[\w-]+:$)/m).filter((job) => /^ {2}[\w-]+:$/m.test(job));
    assert.ok(jobs.length > 0, file);
    for (const job of jobs) assert.match(job, /^ {4}timeout-minutes: \d+$/m, `${file}: ${job.split("\n", 1)[0].trim()}`);
  }
});

test("a refresh that waited for another starts from what that one left", () => {
  const refresh = read("update-gtfs.yml");
  assert.match(refresh, /^ {2}cancel-in-progress: false$/m, "they queue");
  assert.match(refresh, /uses: actions\/checkout@.*\n {8}with:\n(?: {10}.*\n)*? {10}ref: \$\{\{ github\.ref \}\}\n/);
});

test("a fire drill saves no archives and pushes nothing", () => {
  for (const name of ["Choose what to save the archives as", "Commit changed atlas"]) {
    assert.match(step("update-gtfs.yml", name), /^ {8}if: .*inputs\.drill_unreachable == ''$/m, name);
  }
  assert.match(step("update-gtfs.yml", "Save last good archives"), /^ {8}if: always\(\) && steps\.archives\.outputs\.key != ''$/m);
});

/** Run deploy.yml's publish step with a stand-in for curl that records how it was called. */
function publish(t, { token, curlExit = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), "rive-publish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "curl"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/argv'\ncat > '${dir}/stdin'\nexit ${curlExit}\n`);
  chmodSync(join(dir, "curl"), 0o755);
  const summary = join(dir, "summary.md");
  writeFileSync(summary, "");
  const { status, stdout } = spawnSync("bash", ["-e", "-c", script("deploy.yml", "Trigger apex publish")], {
    encoding: "utf8",
    env: { PATH: `${dir}${delimiter}${process.env.PATH}`, TOKEN: token, GITHUB_SHA: "a".repeat(40), GITHUB_STEP_SUMMARY: summary },
  });
  const recorded = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null);
  return { status, stdout, argv: recorded("argv"), stdin: recorded("stdin"), summary: recorded("summary.md") };
}

test("the publish token never reaches a command line, and the call has a deadline", (t) => {
  const run = publish(t, { token: "secret-token" });
  assert.equal(run.status, 0);
  assert.equal(run.stdin, "Authorization: Bearer secret-token\n");
  assert.doesNotMatch(run.argv, /secret-token/);
  assert.match(run.argv, /^-H\n@-$/m);
  assert.match(run.argv, /^--connect-timeout\n\d+\n--max-time\n\d+$/m);
  assert.match(run.argv, new RegExp(`"ref":"${"a".repeat(40)}"`));
  assert.match(run.summary, /Dispatched publish/);
});

test("a token that is set but refused fails the job; an absent one only warns", (t) => {
  const refused = publish(t, { token: "expired", curlExit: 22 });
  assert.notEqual(refused.status, 0);
  assert.doesNotMatch(refused.summary, /Dispatched publish/);
  const absent = publish(t, { token: "" });
  assert.equal(absent.status, 0);
  assert.equal(absent.argv, null);
  assert.match(absent.stdout, /::warning title=Immediate publish skipped::/);
  assert.match(absent.summary, /This commit will still go live/);
});
