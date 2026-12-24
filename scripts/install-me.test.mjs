// scripts/install-me replaces ~/Applications/Rive.app. The one there may be another app.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("install-me", import.meta.url));

/** Run a copy of the script with a home of its own, holding a Rive.app with this identifier. */
function install(t, identifier) {
  const dir = mkdtempSync(join(tmpdir(), "rive-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, "home/Applications/Rive.app");
  mkdirSync(join(dir, "scripts"));
  cpSync(SCRIPT, join(dir, "scripts/install-me"));
  if (identifier) {
    mkdirSync(join(app, "Contents"), { recursive: true });
    writeFileSync(join(app, "Contents/Info.plist"), `<plist><dict>\n<key>CFBundleIdentifier</key><string>${identifier}</string>\n</dict></plist>\n`);
    writeFileSync(join(app, "Contents/mine"), "");
  }
  const { status, stdout } = spawnSync("/bin/bash", [join(dir, "scripts/install-me")], {
    encoding: "utf8",
    env: { HOME: join(dir, "home"), PATH: "/usr/bin:/bin" },
  });
  return { status, stdout, kept: existsSync(join(app, "Contents/mine")), plist: readFileSync(join(app, "Contents/Info.plist"), "utf8") };
}

test("somebody else's Rive.app is left alone, and the script stops", (t) => {
  const { status, stdout, kept } = install(t, "app.rive.editor");
  assert.equal(status, 1);
  assert.ok(kept);
  assert.match(stdout, /Applications\/Rive\.app is another app/);
});

// On a Mac the rest of the script opens a browser and builds the package.
test("our own wrapper is put in place, and replaced", { skip: process.platform === "darwin" }, (t) => {
  for (const identifier of [undefined, "com.thebonhomme.rive.personal"]) {
    const { status, kept, plist } = install(t, identifier);
    assert.equal(status, 0);
    assert.ok(!kept);
    assert.match(plist, /<string>com\.thebonhomme\.rive\.personal<\/string>/);
  }
});
