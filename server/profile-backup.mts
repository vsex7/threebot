import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const BACKUP_FORMAT = "threebot-profile-backup" as const;
export const BACKUP_VERSION = 1 as const;
export const MAX_BACKUP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

export type BackupFileEntry = {
  path: string;
  encoding: "base64";
  sha256: string;
  content: string;
};

export type ProfileBackupBundle = {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  exportedAt: string;
  profileId: string;
  profileName?: string;
  includeVault: boolean;
  includeVaultKey: boolean;
  files: BackupFileEntry[];
  checksum: string;
};

const EXCLUDED_TOP_LEVEL = new Set([
  "profiles.json",
  "profiles.json.lock",
  "personal-profile.json",
  "profiles",
  "t3-token",
  ".bot-mcp-token",
  "t3-data",
  "t3-secrets",
  "gateway.pid",
]);

const EXCLUDED_PATHS = new Set([
  "bots/.botapp/session-secret",
  "bots/.botapp/push.json",
  "bots/.botapp/access.json",
  "bots/.botapp/machines/t3-mcp.json",
]);

const BOT_JSON_RE = /^bots\/[^/]+\/\.bot\/bot\.json$/;

function isProtectedRelativePath(relPath: string): boolean {
  const top = relPath.split("/")[0];
  return (
    EXCLUDED_TOP_LEVEL.has(top)
    || EXCLUDED_PATHS.has(relPath)
    || relPath.endsWith(".lock")
    || relPath.endsWith(".tmp")
    || relPath.endsWith(".db-wal")
    || relPath.endsWith(".db-shm")
  );
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function computeBundleChecksum(files: BackupFileEntry[]): string {
  const canonical = files.map((f) => `${f.path}:${f.sha256}:${f.content.length}`).join("\n");
  return sha256Hex(canonical);
}

/** Validate a relative backup path, rejecting any traversal, absolute path, backslash, or reserved file. */
export function validateBackupRelativePath(relPath: unknown): string {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0")) {
    throw new Error("Invalid backup file path");
  }
  if (relPath.startsWith("/") || relPath.includes("\\") || /^[a-zA-Z]:/.test(relPath)) {
    throw new Error(`Unsafe backup path rejected: ${relPath}`);
  }
  const segments = relPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Path traversal rejected: ${relPath}`);
    }
  }
  const normalized = path.posix.normalize(relPath);
  if (normalized !== relPath || normalized.startsWith("..") || path.posix.isAbsolute(normalized)) {
    throw new Error(`Unsafe backup path rejected: ${relPath}`);
  }
  if (isProtectedRelativePath(normalized)) {
    throw new Error(`Protected profile file cannot be overwritten by backup: ${relPath}`);
  }
  return normalized;
}

async function collectFiles(
  rootDir: string,
  currentDir: string,
  prefix: string,
  options: { includeVault: boolean; includeVaultKey: boolean },
  out: BackupFileEntry[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (isProtectedRelativePath(rel)) continue;
    if (rel === "vault.enc" && !options.includeVault) continue;
    if (rel === ".vault-key" && !(options.includeVault && options.includeVaultKey)) continue;
    if (entry.isSymbolicLink()) continue;

    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(rootDir, fullPath, rel, options, out);
    } else if (entry.isFile()) {
      const data = await readFile(fullPath);
      out.push({
        path: rel,
        encoding: "base64",
        sha256: sha256Hex(data),
        content: data.toString("base64"),
      });
    }
  }
}

export async function exportProfileBackup({
  profileDir,
  profileId,
  profileName,
  includeVault = false,
  includeVaultKey = false,
}: {
  profileDir: string;
  profileId: string;
  profileName?: string;
  includeVault?: boolean;
  includeVaultKey?: boolean;
}): Promise<Buffer> {
  const files: BackupFileEntry[] = [];
  await collectFiles(profileDir, profileDir, "", { includeVault, includeVaultKey }, files);
  const bundle: ProfileBackupBundle = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    profileId,
    ...(profileName ? { profileName } : {}),
    includeVault,
    includeVaultKey: includeVault && includeVaultKey,
    files,
    checksum: computeBundleChecksum(files),
  };
  return gzipAsync(Buffer.from(JSON.stringify(bundle), "utf8"));
}

async function assertNoSymlinkEscape(baseDir: string, relPath: string): Promise<string> {
  const resolvedBase = path.resolve(baseDir);
  const target = path.resolve(resolvedBase, relPath);
  if (!target.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Path escapes profile directory: ${relPath}`);
  }
  const parts = relPath.split("/");
  let cursor = resolvedBase;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) {
        throw new Error(`Symbolic link in restore target rejected: ${relPath}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
  return target;
}

function sanitizeBotJson(data: Buffer): Buffer {
  try {
    const parsed = JSON.parse(data.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return data;
    const obj = { ...(parsed as Record<string, unknown>) };
    obj.projectId = null;
    obj.mainThreadId = null;
    delete obj.memoryTidyRoutineId;
    return Buffer.from(JSON.stringify(obj, null, 2) + "\n", "utf8");
  } catch {
    return data;
  }
}

export async function importProfileBackup({
  profileDir,
  raw,
  resetT3Bindings = true,
}: {
  profileDir: string;
  raw: Buffer;
  resetT3Bindings?: boolean;
}): Promise<{ ok: true; restored: string[] }> {
  let jsonBytes = raw;
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    jsonBytes = await gunzipAsync(raw, { maxOutputLength: MAX_BACKUP_UNCOMPRESSED_BYTES });
  }
  if (jsonBytes.length > MAX_BACKUP_UNCOMPRESSED_BYTES) {
    throw new Error("Backup bundle exceeds maximum allowed size");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonBytes.toString("utf8"));
  } catch {
    throw new Error("Backup bundle is not valid JSON or gzipped JSON");
  }

  const bundle = parsed as Partial<ProfileBackupBundle>;
  if (!bundle || typeof bundle !== "object" || bundle.format !== BACKUP_FORMAT || bundle.version !== BACKUP_VERSION) {
    throw new Error("Unsupported backup bundle format");
  }
  if (!Array.isArray(bundle.files) || typeof bundle.checksum !== "string") {
    throw new Error("Malformed backup bundle");
  }

  const seenPaths = new Set<string>();
  const validated: { relPath: string; data: Buffer }[] = [];
  for (const entry of bundle.files) {
    if (!entry || typeof entry !== "object" || entry.encoding !== "base64" || typeof entry.content !== "string" || typeof entry.sha256 !== "string") {
      throw new Error("Malformed file entry in backup bundle");
    }
    const relPath = validateBackupRelativePath(entry.path);
    if (seenPaths.has(relPath)) {
      throw new Error(`Duplicate path in backup bundle: ${relPath}`);
    }
    seenPaths.add(relPath);
    const data = Buffer.from(entry.content, "base64");
    if (sha256Hex(data) !== entry.sha256) {
      throw new Error(`Checksum mismatch for ${relPath}`);
    }
    validated.push({ relPath, data });
  }

  if (computeBundleChecksum(bundle.files) !== bundle.checksum) {
    throw new Error("Backup bundle checksum verification failed");
  }

  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const restored: string[] = [];
  for (const { relPath, data } of validated) {
    const target = await assertNoSymlinkEscape(profileDir, relPath);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const bytes = resetT3Bindings && BOT_JSON_RE.test(relPath) ? sanitizeBotJson(data) : data;
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
      await rename(temp, target);
    } finally {
      await unlink(temp).catch(() => {});
    }
    restored.push(relPath);
  }

  return { ok: true, restored };
}
