/**
 * Decides whether a refresh may save its last good archives, and under which
 * cache key. Used by .github/workflows/update-gtfs.yml:
 *
 *   node scripts/gtfs-archives.mjs snapshot <file>   right after the restore
 *   node scripts/gtfs-archives.mjs key <file>        after the ingest; prints a key, or nothing
 *
 * A GitHub cache entry cannot be changed, and a run restores only the newest
 * one, so the newest entry is the only copy that counts: an entry without RTL's
 * archive throws RTL's last good archive away, even while the entry before it
 * still holds one.
 *
 * A run whose restore found nothing cannot tell "there was nothing" from "the
 * cache service was down". It may hold less than an entry it never saw, so its
 * set goes to a second family, which the restore reads only when the first has
 * no entry at all.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadCatalogFromFile, regionsFromCatalog } from "./gtfs-catalog.mjs";

/** Holds every registered feed, or everything an entry of this family held before it. */
export const ARCHIVES_PREFIX = "gtfs-archives-";
/** May hold less than an entry this run could not see. */
export const PARTIAL_PREFIX = "gtfs-partial-";

/** { "stm.zip": "<size>:<mtime>" } for every archive in the cache directory. A new download changes the mtime. */
export function listArchives(dir) {
  const archives = {};
  if (!existsSync(dir)) return archives;
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".zip")) continue;
    const { size, mtimeMs } = statSync(join(dir, name));
    archives[name] = `${size}:${mtimeMs}`;
  }
  return archives;
}

/**
 * The key family to save under, or "" to save nothing.
 *
 *   expected    archive names of every registered publication
 *   restored    listArchives() right after the restore, null when it was not taken
 *   present     listArchives() now
 *   matchedKey  the entry the restore used, "" when it found none
 */
export function saveFamily({ expected, restored, present, matchedKey = "" }) {
  const names = Object.keys(present);
  // An archive whose address is no longer registered is nobody's last good copy.
  const before = Object.keys(restored ?? {}).filter((name) => expected.includes(name));
  if (names.length === 0) return "";
  if (before.some((name) => !(name in present))) return "";
  if (restored && expected.every((name) => present[name] === restored[name])) return "";
  if (expected.length > 0 && expected.every((name) => name in present)) return ARCHIVES_PREFIX;
  if (!restored) return "";
  return before.length > 0 && matchedKey.startsWith(ARCHIVES_PREFIX) ? ARCHIVES_PREFIX : PARTIAL_PREFIX;
}

function readSnapshot(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function main([command, snapshotPath]) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const present = listArchives(process.env.GTFS_ARCHIVE_DIR || join(root, ".cache", "gtfs"));
  if (command === "snapshot" && snapshotPath) {
    writeFileSync(snapshotPath, JSON.stringify(present));
    return 0;
  }
  if (command === "key" && snapshotPath) {
    const catalog = loadCatalogFromFile(join(root, "src", "lib", "registry.json"));
    const family = saveFamily({
      expected: regionsFromCatalog(catalog).flatMap((region) =>
        region.feeds.flatMap((feed) => feed.publications.map((publication) => publication.zip)),
      ),
      restored: readSnapshot(snapshotPath),
      present,
      matchedKey: process.env.MATCHED_KEY || "",
    });
    if (family) console.log(`${family}${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`);
    return 0;
  }
  console.error("usage: gtfs-archives.mjs snapshot <file> | key <file>");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
