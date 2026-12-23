/**
 * Commits public/data and pushes it to main. Used by .github/workflows/update-gtfs.yml.
 *
 * An ingest takes minutes, and a push that lands on main meanwhile makes ours
 * a non-fast-forward. When that push left public/data alone, the data commit is
 * rebased onto it and pushed again. When it changed public/data, two atlases
 * were built apart from each other and nothing here can tell which is right, so
 * the run fails and leaves main as it is; the next refresh starts from it.
 *
 * Prints changed=true or changed=false, for $GITHUB_OUTPUT.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const DATA = "public/data";
const MAX_ATTEMPTS = 5;
const BOT = { name: "github-actions[bot]", email: "41898282+github-actions[bot]@users.noreply.github.com" };

/** One git command. Throws with git's own words unless its status is in `accept`. */
function git(cwd, args, accept = [0]) {
  const { status, stdout, stderr, error } = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (error) throw error;
  if (!accept.includes(status)) throw new Error(`git ${args[0]} failed (exit ${status}): ${stderr.trim() || stdout.trim()}`);
  return { status, stdout: stdout.trim(), stderr: stderr.trim() };
}

/**
 * Put the data commit on top of what main has become.
 * Returns "landed" when main already holds it, "rebased", or "unmoved".
 */
function catchUp(cwd, remote, branch) {
  git(cwd, ["fetch", "--quiet", remote, branch]);
  const upstream = git(cwd, ["rev-parse", "FETCH_HEAD"]).stdout;
  if (git(cwd, ["merge-base", "--is-ancestor", "HEAD", upstream], [0, 1]).status === 0) return "landed";
  const base = git(cwd, ["merge-base", "HEAD", upstream], [0, 1]).stdout;
  if (!base) throw new Error(`${branch} no longer shares history with this checkout; the refreshed data was not pushed.`);
  if (base === upstream) return "unmoved";
  const theirs = git(cwd, ["diff", "--name-only", base, upstream, "--", DATA]).stdout;
  if (theirs) {
    throw new Error(
      `${branch} changed ${DATA} while this refresh was running, so the refreshed data was not pushed over it. ` +
        `The next refresh starts from the new data. Changed there: ${theirs.split("\n").join(", ")}`,
    );
  }
  git(cwd, ["rebase", "--quiet", "--autostash", upstream]);
  return "rebased";
}

/** Returns whether main got new data. Throws when it should have and did not. */
export async function pushAtlas({ cwd = process.cwd(), remote = "origin", branch = "main", delayMs = 5_000, log = () => {} } = {}) {
  git(cwd, ["add", "--", DATA]);
  if (git(cwd, ["diff", "--cached", "--quiet", "--", DATA], [0, 1]).status === 0) return false;
  git(cwd, ["config", "user.name", BOT.name]);
  git(cwd, ["config", "user.email", BOT.email]);
  git(cwd, ["commit", "--quiet", "-m", "Refresh official GTFS data", "--", DATA]);

  let refusal = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const push = git(cwd, ["push", "--quiet", remote, `HEAD:${branch}`], [0, 1, 128]);
    if (push.status === 0) return true;
    refusal = push.stderr;
    log(`Push ${attempt}/${MAX_ATTEMPTS} refused: ${refusal}`);
    const state = catchUp(cwd, remote, branch);
    if (state === "landed") return true;
    // Main did not move, so the refusal was something else: give the network or the host a moment.
    if (state === "unmoved" && attempt < MAX_ATTEMPTS) await sleep(delayMs * attempt);
  }
  throw new Error(`${branch} refused the refreshed data ${MAX_ATTEMPTS} times. Last answer: ${refusal}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const changed = await pushAtlas({ log: (line) => console.error(line) });
    if (!changed) console.error("Official feeds unchanged.");
    console.log(`changed=${changed}`);
  } catch (error) {
    console.error(`::error title=Refreshed data not pushed::${error.message.replaceAll("\n", " ")}`);
    process.exitCode = 1;
  }
}
