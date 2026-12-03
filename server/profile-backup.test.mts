import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  exportProfileBackup,
  importProfileBackup,
  type ProfileBackupBundle,
} from "./profile-backup.mts";

const gunzipAsync = promisify(gunzip);
const gzipAsync = promisify(gzip);

function makeBundle(files: { path: string; content: string }[]): Buffer {
  const entries = files.map((f) => {
    const buf = Buffer.from(f.content, "utf8");
    return {
      path: f.path,
      encoding: "base64" as const,
      sha256: createHash("sha256").update(buf).digest("hex"),
      content: buf.toString("base64"),
    };
  });
  const canonical = entries.map((f) => `${f.path}:${f.sha256}:${f.content.length}`).join("\n");
  const checksum = createHash("sha256").update(canonical).digest("hex");
  const bundle: ProfileBackupBundle = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    profileId: "work",
    includeVault: false,
    includeVaultKey: false,
    files: entries,
    checksum,
  };
  return Buffer.from(JSON.stringify(bundle), "utf8");
}

test("exportProfileBackup and importProfileBackup round-trip profile data and respect vault flags", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-backup-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const srcDir = path.join(root, "src");
  await mkdir(path.join(srcDir, "bots", "alpha"), { recursive: true });
  await mkdir(path.join(srcDir, "t3-data"), { recursive: true });
  await writeFile(path.join(srcDir, "settings.json"), JSON.stringify({ userName: "Alice" }));
  await writeFile(path.join(srcDir, "bots", "alpha", "AGENTS.md"), "# Alpha Bot\n");
  await writeFile(path.join(srcDir, "vault.enc"), "encrypted-vault-bytes");
  await writeFile(path.join(srcDir, ".vault-key"), "secret-vault-key");
  await writeFile(path.join(srcDir, "t3-token"), "do-not-export-token");
  await writeFile(path.join(srcDir, "t3-data", "db.sqlite"), "do-not-export-t3-data");

  // Default export omits vault, vault key, tokens, and t3-data.
  const basicGz = await exportProfileBackup({ profileDir: srcDir, profileId: "work", profileName: "Work" });
  const basicBundle = JSON.parse((await gunzipAsync(basicGz)).toString("utf8")) as ProfileBackupBundle;
  assert.deepEqual(basicBundle.files.map((f) => f.path), ["bots/alpha/AGENTS.md", "settings.json"]);

  // Restore into a fresh directory.
  const dstDir = path.join(root, "dst");
  const res = await importProfileBackup({ profileDir: dstDir, raw: basicGz });
  assert.equal(res.ok, true);
  assert.deepEqual(res.restored, ["bots/alpha/AGENTS.md", "settings.json"]);
  assert.equal(await readFile(path.join(dstDir, "settings.json"), "utf8"), JSON.stringify({ userName: "Alice" }));
  assert.equal(await readFile(path.join(dstDir, "bots", "alpha", "AGENTS.md"), "utf8"), "# Alpha Bot\n");

  // With includeVault=true (without includeVaultKey), vault.enc is included but .vault-key is omitted.
  const vaultGz = await exportProfileBackup({ profileDir: srcDir, profileId: "work", includeVault: true });
  const vaultBundle = JSON.parse((await gunzipAsync(vaultGz)).toString("utf8")) as ProfileBackupBundle;
  assert.ok(vaultBundle.files.some((f) => f.path === "vault.enc"));
  assert.ok(!vaultBundle.files.some((f) => f.path === ".vault-key"));

  // With includeVault=true and includeVaultKey=true, both are included.
  const fullGz = await exportProfileBackup({ profileDir: srcDir, profileId: "work", includeVault: true, includeVaultKey: true });
  const fullBundle = JSON.parse((await gunzipAsync(fullGz)).toString("utf8")) as ProfileBackupBundle;
  assert.ok(fullBundle.files.some((f) => f.path === "vault.enc"));
  assert.ok(fullBundle.files.some((f) => f.path === ".vault-key"));
});

test("importProfileBackup rejects path traversal, protected files, symlinks, and bad checksums", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-backup-sec-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dstDir = path.join(root, "dst");
  await mkdir(dstDir, { recursive: true });

  for (const badPath of ["../escape.txt", "/etc/passwd", "a\\b.txt", "C:foo.txt", "bots/../secret", "t3-token", "profiles.json", "t3-data/x"]) {
    const raw = makeBundle([{ path: badPath, content: "bad" }]);
    await assert.rejects(importProfileBackup({ profileDir: dstDir, raw }));
    const gz = await gzipAsync(raw);
    await assert.rejects(importProfileBackup({ profileDir: dstDir, raw: gz }));
  }

  // Tampered checksum is rejected.
  const valid = JSON.parse(makeBundle([{ path: "settings.json", content: "{}" }]).toString("utf8")) as ProfileBackupBundle;
  valid.checksum = "0".repeat(64);
  await assert.rejects(importProfileBackup({ profileDir: dstDir, raw: Buffer.from(JSON.stringify(valid)) }), /checksum/i);

  // Symlink target is rejected.
  const outside = path.join(root, "outside");
  await mkdir(outside, { recursive: true });
  await symlink(outside, path.join(dstDir, "bots"));
  const symlinkBundle = makeBundle([{ path: "bots/evil.txt", content: "hi" }]);
  await assert.rejects(importProfileBackup({ profileDir: dstDir, raw: symlinkBundle }), /Symbolic link/);
});
