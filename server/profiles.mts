import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { get, type IncomingMessage } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFileLock } from "./file-lock.mts";
import {
  createManagedT3Supervisor,
  findT3Binary,
  pickManagedT3Port,
  provisionManagedT3,
  type ManagedT3Status,
} from "./profile-t3-manager.mts";
import { createAccessStore, createTailscale, serveOwner } from "./remote-access.mts";
import { T3Client } from "./t3rpc.mts";

/**
 * Another user profile: its own gateway process, data folder and T3 Code environment. It never gets
 * the default profile's T3 token, Vault or sessions, and only answers on this device (unless
 * opt-in Tailscale remote access is enabled on the profile).
 */
export type Profile = {
  id: string; name: string; port: number; color?: ProfileColor; avatar?: ProfileAvatar; archived?: boolean;
  t3Url: string; environmentId: string; t3SecretsDir?: string;
  managedT3?: boolean; managedT3Port?: number; allowTailscale?: boolean;
};

export type UserProfile = {
  id: string; name: string; url: string; port?: number; color?: ProfileColor; avatar?: ProfileAvatar;
  archived?: boolean; t3Url?: string; t3SecretsDir?: string;
  managedT3?: boolean; managedT3Port?: number; allowTailscale?: boolean;
};

const ID = /^[a-z][a-z0-9-]{0,31}$/;
export const PROFILE_COLORS = ["slate", "blue", "green", "purple", "rose", "amber"] as const;
type ProfileColor = typeof PROFILE_COLORS[number];
const PROFILE_AVATARS = ["initials", "person", "work", "book", "code", "star"] as const;
type ProfileAvatar = typeof PROFILE_AVATARS[number];
const BACKOFF_MS = [5_000, 10_000, 30_000, 60_000] as const;
const HEALTHY_RESET_MS = 30_000;

function profileStyle(value: { name?: unknown; color?: unknown; avatar?: unknown }) {
  if (typeof value.name !== "string" || !value.name.trim() || value.name.trim().length > 40) throw new Error("Profile names must be 1–40 characters");
  if (value.color !== undefined && !PROFILE_COLORS.includes(value.color as ProfileColor)) throw new Error("Choose a profile color");
  if (value.avatar !== undefined && !PROFILE_AVATARS.includes(value.avatar as ProfileAvatar)) throw new Error("Choose a profile avatar");
  return { name: value.name.trim(), color: (value.color ?? "slate") as ProfileColor, avatar: (value.avatar ?? "initials") as ProfileAvatar };
}

const primary = { id: "personal", name: "Personal" };
/** The default profile's Tailscale listener, when none is configured (remote-access.mts). Profiles keep off it. */
const tailnetDefault = (primaryPort: number) => primaryPort + 1;
const profileFile = (home: string) => path.join(home, "profiles.json");
const personalFile = (home: string) => path.join(home, "personal-profile.json");
export function personalProfile(home: string) {
  const file = personalFile(home);
  return existsSync(file) ? { ...primary, ...profileStyle(JSON.parse(readFileSync(file, "utf8"))) } : primary;
}
export const profileHome = (home: string, id: string) => path.join(home, "profiles", id);
const profileHost = (id: string) => `${id}.threebot.localhost`;
export const profileUrl = (p: { id: string; port: number }) => `http://${p.id === primary.id ? "127.0.0.1" : profileHost(p.id)}:${p.port}`;

/** Where the default profile's T3 Code leaves secret-card values, as the gateway works it out. */
export const defaultT3SecretsDir = (env: NodeJS.ProcessEnv = process.env) => env.T3_SECRETS_DIR ?? path.join(homedir(), ".t3", "userdata", "secrets", "files");

/** The real path, through symlinks (macOS's /tmp is /private/tmp), even for a folder that doesn't exist yet. */
function canonical(dir: string): string {
  const resolved = path.resolve(dir);
  try { return realpathSync(resolved); }
  catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(canonical(parent), path.basename(resolved));
  }
}

/** A profile reading another profile's secrets folder (or one inside or around it) would take its Vault logins. */
function sharesSecrets(dir: string, other: string) {
  const a = canonical(dir), b = canonical(other);
  const within = (root: string, candidate: string) => { const rel = path.relative(root, candidate); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); };
  return within(a, b) || within(b, a);
}

function effectiveSecretsDir(home: string, profile: Pick<Profile, "id" | "t3SecretsDir">): string {
  return profile.t3SecretsDir ?? path.join(profileHome(home, profile.id), "t3-secrets");
}

function assertNoSecretsOverlap(
  home: string,
  candidateDir: string,
  primaryT3SecretsDir: string,
  profiles: Profile[],
  excludeId?: string,
) {
  if (sharesSecrets(candidateDir, primaryT3SecretsDir)) {
    throw new Error("Choose the secrets directory of this profile's own T3 Code environment");
  }
  for (const other of profiles) {
    if (other.id === excludeId) continue;
    if (sharesSecrets(candidateDir, effectiveSecretsDir(home, other))) {
      throw new Error("Choose a secrets directory that does not overlap with another profile's T3 secrets directory");
    }
  }
}

export function normalizeT3Url(input: string) {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("T3 URL must be an HTTP origin, such as http://127.0.0.1:4773");
  }
  return url.origin;
}

export function readProfiles(home: string, primaryPort: number): Profile[] {
  const file = profileFile(home);
  if (!existsSync(file)) return [];
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(value)) throw new Error("profiles.json must contain an array");
  const ids = new Set([primary.id]);
  const ports = new Set([primaryPort]);
  const t3Urls = new Set<string>();
  const environments = new Set<string>();
  for (const profile of value as Profile[]) {
    if (!profile || typeof profile.id !== "string" || !ID.test(profile.id) || ids.has(profile.id)) throw new Error("Invalid or duplicate profile ID");
    profileStyle(profile);
    if (profile.archived !== undefined && typeof profile.archived !== "boolean") throw new Error("Invalid archived flag");
    if (profile.managedT3 !== undefined && typeof profile.managedT3 !== "boolean") throw new Error("Invalid managedT3 flag");
    if (profile.allowTailscale !== undefined && typeof profile.allowTailscale !== "boolean") throw new Error("Invalid allowTailscale flag");
    if (profile.managedT3Port !== undefined && (!Number.isInteger(profile.managedT3Port) || profile.managedT3Port < 1024 || profile.managedT3Port > 65535)) {
      throw new Error("Invalid managedT3Port");
    }
    if (!Number.isInteger(profile.port) || profile.port < 1024 || profile.port > 65535 || ports.has(profile.port)) throw new Error("Each profile needs its own port between 1024 and 65535");
    ids.add(profile.id);
    ports.add(profile.port);
    if (typeof profile.t3Url !== "string") throw new Error("Each profile needs a T3 URL");
    profile.t3Url = normalizeT3Url(profile.t3Url);
    if (typeof profile.environmentId !== "string" || !profile.environmentId || environments.has(profile.environmentId) || t3Urls.has(profile.t3Url)) throw new Error("Each profile needs its own T3 Code environment");
    if (profile.t3SecretsDir !== undefined && (typeof profile.t3SecretsDir !== "string" || !path.isAbsolute(profile.t3SecretsDir))) throw new Error("T3 secrets directory must be an absolute path");
    t3Urls.add(profile.t3Url);
    environments.add(profile.environmentId);
  }
  return value as Profile[];
}

async function readEnvironment(url: string, signal = AbortSignal.timeout(3000)) {
  const response = await fetch(`${url}/.well-known/t3/environment`, { signal, redirect: "error" });
  if (!response.ok) throw new Error(`T3 Code at ${url} returned HTTP ${response.status}`);
  const descriptor = await response.json();
  if (typeof descriptor?.environmentId !== "string" || !descriptor.environmentId) throw new Error(`T3 Code at ${url} did not give an environment ID`);
  return descriptor;
}

async function environmentDescriptor(url: string, signal?: AbortSignal) {
  const descriptor = await readEnvironment(url, signal);
  return {
    id: descriptor.environmentId as string,
    label: typeof descriptor.label === "string" ? descriptor.label.slice(0, 120) : null,
    version: typeof descriptor.serverVersion === "string" ? descriptor.serverVersion.slice(0, 80) : null,
  };
}

export function createProfileT3Guard(url: string, expected: string) {
  if (!expected) throw new Error("Missing T3 Code environment identity for this profile");
  let pending: Promise<Awaited<ReturnType<typeof readEnvironment>>> | undefined;
  return () => {
    // Coalesce only overlapping reads; a finished check cannot authorize a later connection.
    pending ??= readEnvironment(url)
      .catch(() => { throw Object.assign(new Error("This profile's T3 Code environment is unavailable"), { status: 503 }); })
      .then(descriptor => {
        if (descriptor.environmentId !== expected) throw Object.assign(new Error("This address now points to a different T3 Code environment"), { status: 409 });
        return descriptor;
      })
      .finally(() => { pending = undefined; });
    return pending;
  };
}
const environmentId = async (url: string) => (await environmentDescriptor(url)).id;

export type ProfileGatewayDiagnostic = {
  gatewayError: string | null;
  retryInMs: number | null;
  managedT3?: ManagedT3Status;
};

export type ProfileConnection = {
  url: string; label?: string | null; version?: string | null;
  status: "connected" | "offline" | "different-environment" | "token-required" | "unchecked" | "archived";
  gateway?: "available" | "unavailable" | "archived";
  gatewayError?: string | null;
  retryInMs?: number | null;
  managedT3?: ManagedT3Status;
};

async function inspectProfileConnection(url: string, token: string, expected?: string): Promise<ProfileConnection> {
  const signal = AbortSignal.timeout(2000);
  let descriptor;
  try { descriptor = await environmentDescriptor(url, signal); }
  catch { return { url, status: "offline" }; }
  const info = { url, label: descriptor.label, version: descriptor.version };
  // The credential stays with its original T3 environment even if the configured address is reused.
  if (expected && descriptor.id !== expected) return { ...info, status: "different-environment" };
  if (!token) return { ...info, status: "token-required" };
  try {
    const response = await fetch(`${url}/api/auth/session`, {
      signal, redirect: "error", headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    if (response.status === 401 || response.status === 403) return { ...info, status: "token-required" };
    if (response.ok) {
      const session = await response.json();
      if (typeof session?.authenticated === "boolean") {
        return { ...info, status: session.authenticated ? "connected" : "token-required" };
      }
    }
  } catch { /* Older or unreachable auth endpoints leave the descriptor independently verified. */ }
  return { ...info, status: "unchecked" };
}

const profileTokenFile = (home: string, id: string) => path.join(profileHome(home, id), "t3-token");

function reservedProfilePorts(
  profiles: Profile[],
  primaryPort: number,
  reservedPorts: number[] = [],
  excludeId?: string,
): Set<number> {
  const ports = new Set<number>([
    primaryPort,
    tailnetDefault(primaryPort),
    ...reservedPorts,
  ]);
  for (const other of profiles) {
    if (other.id === excludeId) continue;
    ports.add(other.port);
    if (other.allowTailscale && other.port < 65535) ports.add(other.port + 1);
    if (typeof other.managedT3Port === "number") ports.add(other.managedT3Port);
  }
  return ports;
}

export async function cleanupProfileTailscale(home: string, id: string): Promise<void> {
  const store = createAccessStore(path.join(profileHome(home, id), "bots", ".botapp", "access.json"));
  const state = await store.read();
  const saved = state.tailscale;
  if (!saved?.enabled || !saved.httpsPort) return;
  try {
    const tailscale = createTailscale();
    if (tailscale.bin) {
      const owner = serveOwner(await tailscale.serveConfig(), saved.httpsPort);
      if (saved.port && owner === `http://127.0.0.1:${saved.port}`) {
        await tailscale.unserve(saved.httpsPort);
      }
    }
  } catch {
    // Best-effort cleanup; ignore when tailscale is absent or not running.
  }
  await store.update({ tailscale: { ...saved, enabled: false } }).catch(() => {});
}

export async function profileConnections({
  home, profiles, current, t3Url, token, gatewayStatus,
}: {
  home: string; profiles: Profile[]; current: string; t3Url: string; token: string;
  gatewayStatus?: Record<string, ProfileGatewayDiagnostic>;
}) {
  const own = profiles.find(profile => profile.id === current);
  const targets = current === primary.id
    ? [{ id: current, t3Url }, ...profiles]
    : [{ id: current, t3Url, environmentId: own?.environmentId, managedT3: own?.managedT3 }];
  const results = await Promise.all(targets.map(async (target: {
    id: string; t3Url: string; environmentId?: string; archived?: boolean; port?: number; managedT3?: boolean;
  }): Promise<[string, ProfileConnection]> => {
    const url = normalizeT3Url(target.t3Url);
    if (target.archived) return [target.id, { url, status: "archived", gateway: "archived" }];
    // Each profile is checked with its own token; the default one's never goes to another environment.
    const credential = target.id === current ? token : await readFile(profileTokenFile(home, target.id), "utf8").then(text => text.trim()).catch(() => "");
    const [connection, available] = await Promise.all([
      inspectProfileConnection(url, credential, target.environmentId),
      target.id === current || (target.port !== undefined && profileGatewayAvailable({ id: target.id, port: target.port })),
    ]);
    const diag = target.id !== current ? gatewayStatus?.[target.id] : undefined;
    return [target.id, {
      ...connection,
      gateway: available ? "available" : "unavailable",
      ...(diag ? {
        gatewayError: available ? null : diag.gatewayError,
        retryInMs: available ? null : diag.retryInMs,
        ...(diag.managedT3 ? { managedT3: diag.managedT3 } : {}),
      } : {}),
    }];
  }));
  return Object.fromEntries(results);
}

function profileGatewayAvailable(profile: { id: string; port: number }) {
  return new Promise<boolean>(resolve => {
    // Keep the probe on IPv4 loopback and preserve the profile's Host, even where *.localhost
    // only resolves in the browser. The worker's identity distinguishes it from a port collision.
    const req = get({ hostname: "127.0.0.1", port: profile.port, path: "/api/health",
      headers: { host: new URL(profileUrl(profile)).host }, signal: AbortSignal.timeout(700),
    }, res => {
      if (res.statusCode !== 200) { res.resume(); resolve(false); return; }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        body += chunk;
        if (body.length > 4096) { resolve(false); res.destroy(); }
      });
      res.once("end", () => {
        try {
          const health = JSON.parse(body);
          resolve(health?.ok === true && health.profile === profile.id);
        } catch { resolve(false); }
      });
      res.once("error", () => resolve(false));
    });
    req.once("error", () => resolve(false));
  });
}

async function writeTokenAtomically(file: string, token: string) {
  const temporary = file + `.${process.pid}.tmp`;
  try {
    await writeFile(temporary, token + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(() => {}); }
}

export async function renewProfileToken(home: string, primaryPort: number, id: string, input: unknown, primaryToken?: string) {
  if (typeof input !== "string" || !input.trim() || /\s/.test(input.trim())) throw new Error("Enter one T3 Code access token");
  const token = input.trim();
  if (primaryToken && token === primaryToken.trim()) throw new Error("Use a token from this profile's own T3 Code environment");
  const profile = readProfiles(home, primaryPort).find(p => p.id === id && !p.archived);
  if (!profile) throw new Error("Choose an active additional profile");
  const connection = await inspectProfileConnection(profile.t3Url, token, profile.environmentId);
  if (connection.status === "different-environment") throw new Error("This address now points to a different T3 Code environment");
  if (connection.status === "offline") throw new Error("Start this profile's T3 Code environment first");
  if (connection.status !== "connected") throw new Error("T3 Code could not verify this access token");
  await updateProfiles(home, primaryPort, async profiles => {
    const latest = profiles.find(p => p.id === id && !p.archived);
    if (!latest || latest.t3Url !== profile.t3Url || latest.environmentId !== profile.environmentId) throw new Error("The profile connection changed. Try again");
    await writeTokenAtomically(profileTokenFile(home, id), token);
  });
}

export async function addProfile({
  home, primaryPort, primaryT3Url, primaryT3SecretsDir = defaultT3SecretsDir(), primaryToken,
  reservedPorts = [], id, name, port, t3Url, token, t3SecretsDir, color, avatar, managedT3, managedT3Port, allowTailscale,
}: {
  home: string; primaryPort: number; primaryT3Url: string; primaryT3SecretsDir?: string; primaryToken?: string;
  reservedPorts?: number[];
  id: string; name: string; port: number; t3Url: string; token: string; t3SecretsDir?: string;
  color?: unknown; avatar?: unknown; managedT3?: boolean; managedT3Port?: number; allowTailscale?: boolean;
}) {
  if (!ID.test(id) || id === primary.id) throw new Error("Choose a profile ID such as work. Personal is the existing profile");
  const style = profileStyle({ name, color, avatar });
  if (!token || /\s/.test(token)) throw new Error("Enter one T3 Code access token");
  // Personal's token is never sent to another environment, not even to be refused there.
  if (primaryToken && token === primaryToken.trim()) throw new Error("Use a token from this profile's own T3 Code environment");
  t3Url = normalizeT3Url(t3Url);
  const existing = readProfiles(home, primaryPort);
  if (existing.some(p => p.id === id)) throw new Error(`Profile ${id} already exists`);
  if (t3SecretsDir !== undefined) {
    if (!path.isAbsolute(t3SecretsDir)) throw new Error("T3 secrets directory must be an absolute path");
    assertNoSecretsOverlap(home, t3SecretsDir, primaryT3SecretsDir, existing);
  } else {
    assertNoSecretsOverlap(home, path.join(profileHome(home, id), "t3-secrets"), primaryT3SecretsDir, existing);
  }
  const reserved = reservedProfilePorts(existing, primaryPort, reservedPorts);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || reserved.has(port) || port === managedT3Port) {
    throw new Error("Choose an unused profile port between 1024 and 65535");
  }
  if (allowTailscale && (port + 1 > 65535 || reserved.has(port + 1) || port + 1 === managedT3Port)) {
    throw new Error("Choose an unused profile port between 1024 and 65535 (Tailscale requires port + 1)");
  }
  const [personalEnvironment, targetEnvironment] = await Promise.all([
    managedT3 ? environmentId(normalizeT3Url(primaryT3Url)).catch(() => null) : environmentId(normalizeT3Url(primaryT3Url)),
    environmentId(t3Url),
  ]);
  if ((personalEnvironment && targetEnvironment === personalEnvironment) || existing.some(p => p.environmentId === targetEnvironment || p.t3Url === t3Url)) {
    throw new Error("Choose a different T3 Code environment for this profile");
  }
  const client = new T3Client({ baseUrl: t3Url, token, clientLabel: "threebot profile setup", beforeRequest: createProfileT3Guard(t3Url, targetEnvironment) });
  try { await client.connect(); }
  catch { throw new Error("Could not sign in to the T3 Code environment. Check its URL and token"); }
  finally { client.close(); }

  return updateProfiles(home, primaryPort, async (latest, save) => {
    const latestReserved = reservedProfilePorts(latest, primaryPort, reservedPorts);
    if (latest.some(p => p.id === id || p.environmentId === targetEnvironment || p.t3Url === t3Url)
      || latestReserved.has(port)
      || port === managedT3Port
      || (allowTailscale && (port + 1 > 65535 || latestReserved.has(port + 1) || port + 1 === managedT3Port))) {
      throw new Error("That profile ID, port, or T3 environment is already in use");
    }
    const candidateSecrets = t3SecretsDir ?? path.join(profileHome(home, id), "t3-secrets");
    assertNoSecretsOverlap(home, candidateSecrets, primaryT3SecretsDir, latest);
    const dir = profileHome(home, id);
    const tokenFile = path.join(dir, "t3-token");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(tokenFile, token + "\n", { flag: "wx", mode: 0o600 });
    const profile: Profile = {
      id, ...style, port, t3Url, environmentId: targetEnvironment,
      ...(t3SecretsDir ? { t3SecretsDir } : {}),
      ...(managedT3 ? { managedT3: true, ...(managedT3Port ? { managedT3Port } : {}) } : {}),
      ...(allowTailscale ? { allowTailscale: true } : {}),
    };
    try { await save([...latest, profile]); }
    catch (error) { await unlink(tokenFile).catch(() => {}); throw error; }
    return profile;
  });
}

async function isStaleLock(lockPath: string): Promise<boolean> {
  try {
    const [raw, info] = await Promise.all([readFile(lockPath, "utf8"), stat(lockPath)]);
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        try {
          process.kill(parsed.pid, 0);
          return false;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ESRCH") return true;
          if (code === "EPERM") return false;
        }
      }
    } catch { /* Legacy empty or truncated lock falls back to mtime age. */ }
    return Date.now() - info.mtimeMs > 30_000;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    return false;
  }
}

async function updateProfiles<T>(home: string, port: number, update: (current: Profile[], save: (profiles: Profile[]) => Promise<void>) => Promise<T>) {
  return withFileLock(profileFile(home), async () => {
    const lock = profileFile(home) + ".lock";
    const temp = profileFile(home) + `.${process.pid}.tmp`;
    await mkdir(home, { recursive: true, mode: 0o700 });
    const lockBody = () => JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + "\n";
    try { await writeFile(lock, lockBody(), { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await isStaleLock(lock))) throw new Error("Another profile change is being saved. Try again");
      await unlink(lock).catch(() => {});
      try { await writeFile(lock, lockBody(), { flag: "wx", mode: 0o600 }); }
      catch (retryError) {
        if ((retryError as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Another profile change is being saved. Try again");
        throw retryError;
      }
    }
    try {
      return await update(readProfiles(home, port), async profiles => {
        await writeFile(temp, JSON.stringify(profiles, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        await rename(temp, profileFile(home));
      });
    } finally {
      await unlink(temp).catch(() => {});
      await unlink(lock).catch(() => {});
    }
  });
}

export async function editProfile(
  home: string,
  primaryPort: number,
  id: string,
  patch: {
    name?: unknown; color?: unknown; avatar?: unknown; archived?: boolean; allowTailscale?: unknown;
    port?: unknown; t3Url?: unknown; t3SecretsDir?: unknown; t3Token?: unknown;
  },
  context: {
    primaryT3Url?: string;
    primaryT3SecretsDir?: string;
    primaryToken?: string;
    reservedPorts?: number[];
  } = {},
) {
  const { primaryT3Url, primaryT3SecretsDir = defaultT3SecretsDir(), primaryToken, reservedPorts = [] } = context;

  // Validate pre-lock async T3 connection / token changes.
  let nextT3Url: string | undefined;
  let nextEnvironmentId: string | undefined;
  let nextToken: string | undefined;
  let checkedExistingConnection: { t3Url: string; environmentId: string } | undefined;

  if (patch.t3Token !== undefined) {
    if (id === primary.id) throw new Error("Cannot edit connection settings on the default profile");
    if (typeof patch.t3Token !== "string" || !patch.t3Token.trim() || /\s/.test(patch.t3Token.trim())) {
      throw new Error("Enter one T3 Code access token");
    }
    nextToken = patch.t3Token.trim();
    if (primaryToken && nextToken === primaryToken.trim()) {
      throw new Error("Use a token from this profile's own T3 Code environment");
    }
  }

  if (patch.t3Url !== undefined) {
    if (id === primary.id) throw new Error("Cannot edit connection settings on the default profile");
    if (typeof patch.t3Url !== "string" || !patch.t3Url.trim()) throw new Error("Enter a valid T3 Code URL");
    nextT3Url = normalizeT3Url(patch.t3Url.trim());
    if (primaryT3Url && nextT3Url === normalizeT3Url(primaryT3Url)) {
      throw new Error("Choose a different T3 Code environment for this profile");
    }
    const [personalEnv, targetEnv] = await Promise.all([
      primaryT3Url ? environmentId(normalizeT3Url(primaryT3Url)).catch(() => null) : Promise.resolve(null),
      environmentId(nextT3Url),
    ]);
    if (personalEnv && targetEnv === personalEnv) {
      throw new Error("Choose a different T3 Code environment for this profile");
    }
    nextEnvironmentId = targetEnv;

    if (nextToken) {
      const client = new T3Client({
        baseUrl: nextT3Url,
        token: nextToken,
        clientLabel: "threebot profile edit",
        beforeRequest: createProfileT3Guard(nextT3Url, nextEnvironmentId),
      });
      try { await client.connect(); }
      catch { throw new Error("Could not sign in to the T3 Code environment. Check its URL and token"); }
      finally { client.close(); }
    }
  } else if (nextToken) {
    const existing = readProfiles(home, primaryPort).find(p => p.id === id);
    if (!existing) throw new Error("Choose an additional profile to edit");
    if (existing.managedT3) throw new Error("Managed T3 connection settings are automatic");
    checkedExistingConnection = { t3Url: existing.t3Url, environmentId: existing.environmentId };
    const client = new T3Client({
      baseUrl: existing.t3Url,
      token: nextToken,
      clientLabel: "threebot profile edit",
      beforeRequest: createProfileT3Guard(existing.t3Url, existing.environmentId),
    });
    try { await client.connect(); }
    catch { throw new Error("Could not sign in to the T3 Code environment. Check its URL and token"); }
    finally { client.close(); }
  }

  let flippedTailscaleOff = false;
  const result = await updateProfiles(home, primaryPort, async (profiles, save) => {
    if (id === primary.id) {
      if (patch.archived !== undefined) throw new Error("The default profile stays available");
      if (patch.allowTailscale !== undefined) throw new Error("Use Remote Access settings for the default profile");
      if (patch.port !== undefined || patch.t3Url !== undefined || patch.t3SecretsDir !== undefined || patch.t3Token !== undefined) {
        throw new Error("Cannot edit connection settings on the default profile");
      }
      const current = personalProfile(home);
      const style = profileStyle({
        name: patch.name ?? current.name,
        color: patch.color ?? ("color" in current ? current.color : undefined),
        avatar: patch.avatar ?? ("avatar" in current ? current.avatar : undefined),
      });
      const file = personalFile(home);
      const temp = `${file}.${process.pid}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(style) + "\n", { flag: "wx", mode: 0o600 });
        await rename(temp, file);
      } finally { await unlink(temp).catch(() => {}); }
      return;
    }

    const profile = profiles.find(p => p.id === id);
    if (!profile) throw new Error("Choose an additional profile to edit");

    if (patch.allowTailscale !== undefined && typeof patch.allowTailscale !== "boolean") {
      throw new Error("Invalid allowTailscale flag");
    }
    if (profile.managedT3 && (patch.t3Url !== undefined || patch.t3SecretsDir !== undefined || patch.t3Token !== undefined)) {
      throw new Error("Managed T3 connection settings are automatic");
    }
    if (checkedExistingConnection && (profile.t3Url !== checkedExistingConnection.t3Url || profile.environmentId !== checkedExistingConnection.environmentId)) {
      throw new Error("The profile connection changed. Try again");
    }

    const nextAllowTailscale = patch.allowTailscale !== undefined ? (patch.allowTailscale as boolean) : Boolean(profile.allowTailscale);
    const reserved = reservedProfilePorts(profiles, primaryPort, reservedPorts, id);
    let nextPort = profile.port;
    if (patch.port !== undefined) {
      if (typeof patch.port !== "number" || !Number.isInteger(patch.port) || patch.port < 1024 || patch.port > 65535) {
        throw new Error("Choose a profile port between 1024 and 65535");
      }
      if (reserved.has(patch.port) || patch.port === profile.managedT3Port) {
        throw new Error("Choose an unused profile port between 1024 and 65535");
      }
      nextPort = patch.port;
    }
    if (nextAllowTailscale && (patch.port !== undefined || patch.allowTailscale === true)) {
      if (nextPort + 1 > 65535 || reserved.has(nextPort + 1) || nextPort + 1 === profile.managedT3Port) {
        throw new Error("Choose an unused profile port between 1024 and 65535 (Tailscale requires port + 1)");
      }
    }

    if (nextT3Url && nextEnvironmentId) {
      if (profiles.some(p => p.id !== id && (p.t3Url === nextT3Url || p.environmentId === nextEnvironmentId))) {
        throw new Error("Choose a different T3 Code environment for this profile");
      }
    }

    let nextSecretsDir = profile.t3SecretsDir;
    if (patch.t3SecretsDir !== undefined) {
      if (patch.t3SecretsDir === null || patch.t3SecretsDir === "") {
        nextSecretsDir = undefined;
      } else {
        if (typeof patch.t3SecretsDir !== "string" || !path.isAbsolute(patch.t3SecretsDir)) {
          throw new Error("T3 secrets directory must be an absolute path");
        }
        assertNoSecretsOverlap(home, patch.t3SecretsDir, primaryT3SecretsDir, profiles, id);
        nextSecretsDir = patch.t3SecretsDir;
      }
    }

    if (nextToken) {
      await writeTokenAtomically(profileTokenFile(home, id), nextToken);
    }

    const updated: Profile = {
      ...profile,
      ...profileStyle({ name: patch.name ?? profile.name, color: patch.color ?? profile.color, avatar: patch.avatar ?? profile.avatar }),
      port: nextPort,
      ...(nextT3Url ? { t3Url: nextT3Url } : {}),
      ...(nextEnvironmentId ? { environmentId: nextEnvironmentId } : {}),
      ...(patch.archived === undefined ? {} : { archived: patch.archived }),
      ...(patch.allowTailscale === undefined ? {} : { allowTailscale: patch.allowTailscale as boolean }),
    };
    if (nextSecretsDir) updated.t3SecretsDir = nextSecretsDir;
    else delete updated.t3SecretsDir;

    await save(profiles.map(p => p.id === id ? updated : p));
    flippedTailscaleOff = Boolean(profile.allowTailscale) && patch.allowTailscale === false;
    return updated;
  });
  if (flippedTailscaleOff) {
    await cleanupProfileTailscale(home, id);
  }
  return result;
}

export async function removeProfile(home: string, primaryPort: number, id: string): Promise<Profile> {
  if (id === primary.id) throw new Error("The default profile cannot be removed");
  const removed = await updateProfiles(home, primaryPort, async (profiles, save) => {
    const target = profiles.find(p => p.id === id);
    if (!target) throw new Error("Profile not found");
    if (!target.archived) throw new Error("Archive this profile before deleting it");
    await save(profiles.filter(p => p.id !== id));
    return target;
  });
  await cleanupProfileTailscale(home, id);
  await rm(profileHome(home, id), { recursive: true, force: true });
  return removed;
}

async function pickProfilePort(primaryPort: number, avoidPorts: Set<number>, requireNextPort = false): Promise<number> {
  const canBind = (port: number) => new Promise<boolean>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    probe.listen(port, "127.0.0.1", () => {
      probe.close(error => error ? reject(error) : resolve(true));
    });
  });
  const usable = async (port: number) => {
    if (port > 65535 || avoidPorts.has(port)) return false;
    if (requireNextPort && (port + 1 > 65535 || avoidPorts.has(port + 1))) return false;
    if (!(await canBind(port))) return false;
    if (requireNextPort && !(await canBind(port + 1))) return false;
    return true;
  };
  let candidate = primaryPort + 1;
  for (let tried = 0; tried < 200; tried++, candidate++) {
    if (candidate > 65535) candidate = 3781;
    if (await usable(candidate)) return candidate;
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const picked = (probe.address() as AddressInfo).port;
        probe.close(error => error ? reject(error) : resolve(picked));
      });
    });
    if (!avoidPorts.has(port) && (!requireNextPort || (port + 1 <= 65535 && !avoidPorts.has(port + 1) && await canBind(port + 1)))) {
      return port;
    }
  }
  throw new Error("Could not find an available profile port");
}

export async function addLocalProfile({
  home, primaryPort, primaryT3Url, primaryT3SecretsDir = defaultT3SecretsDir(), primaryToken,
  reservedPorts = [], name, color, avatar, managedT3, t3Url, token, t3SecretsDir, allowTailscale,
}: {
  home: string; primaryPort: number; primaryT3Url: string; primaryT3SecretsDir?: string; primaryToken?: string;
  /** Ports the default profile may still listen on, such as a Tailscale listener. */
  reservedPorts?: number[]; name: unknown; color: unknown; avatar: unknown;
  managedT3?: unknown; t3Url?: unknown; token?: unknown; t3SecretsDir?: unknown; allowTailscale?: unknown;
}) {
  const style = profileStyle({ name, color, avatar });
  if (allowTailscale !== undefined && typeof allowTailscale !== "boolean") throw new Error("Invalid allowTailscale flag");
  if (managedT3 !== undefined && typeof managedT3 !== "boolean") throw new Error("Invalid managedT3 flag");

  const existing = readProfiles(home, primaryPort);
  const base = style.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
  const prefix = /^[a-z]/.test(base) && base !== primary.id ? base : "profile";
  let id = prefix;
  for (let n = 2; existing.some(p => p.id === id) || existsSync(profileHome(home, id)); n++) id = `${prefix}-${n}`;

  const avoidPorts = reservedProfilePorts(existing, primaryPort, reservedPorts);
  try {
    const parsedPrimary = Number(new URL(primaryT3Url).port);
    if (Number.isInteger(parsedPrimary) && parsedPrimary > 0) avoidPorts.add(parsedPrimary);
  } catch { /* ignore */ }

  if (managedT3) {
    const t3Bin = findT3Binary();
    if (!t3Bin) throw new Error("Managed local T3 Code is not available (t3 binary not found)");
    const port = await pickProfilePort(primaryPort, avoidPorts, Boolean(allowTailscale));
    avoidPorts.add(port);
    if (allowTailscale) avoidPorts.add(port + 1);
    const t3Port = await pickManagedT3Port(avoidPorts);
    const provisioned = await provisionManagedT3({
      t3Bin,
      profileDir: profileHome(home, id),
      port: t3Port,
      avoidPorts,
      label: `Threebot ${id}`,
    });
    try {
      return await addProfile({
        home, primaryPort, primaryT3Url, primaryT3SecretsDir, primaryToken, reservedPorts,
        id, ...style, port,
        t3Url: provisioned.t3Url,
        token: provisioned.token,
        t3SecretsDir: provisioned.secretsDir,
        managedT3: true,
        managedT3Port: provisioned.port,
        allowTailscale: Boolean(allowTailscale),
      });
    } catch (error) {
      await provisioned.stop().catch(() => {});
      await rm(profileHome(home, id), { recursive: true, force: true }).catch(() => {});
      throw error;
    } finally {
      await provisioned.stop().catch(() => {});
    }
  }

  if (typeof token !== "string" || typeof t3Url !== "string") throw new Error("Enter a T3 Code URL and access token");
  if (t3SecretsDir != null && typeof t3SecretsDir !== "string") throw new Error("T3 secrets directory must be an absolute path");
  const url = new URL(normalizeT3Url(t3Url.trim()));
  if (url.hostname !== "127.0.0.1") throw new Error("Enter a local T3 Code URL using 127.0.0.1");
  const connection = { t3Url: url.origin, token: token.trim(), ...(t3SecretsDir?.trim() ? { t3SecretsDir: t3SecretsDir.trim() } : {}) };
  try {
    const parsedPort = Number(url.port);
    if (Number.isInteger(parsedPort) && parsedPort > 0) avoidPorts.add(parsedPort);
  } catch { /* ignore */ }
  const port = await pickProfilePort(primaryPort, avoidPorts, Boolean(allowTailscale));
  return addProfile({
    home, primaryPort, primaryT3Url, primaryT3SecretsDir, primaryToken, reservedPorts,
    id, ...style, port, ...connection, allowTailscale: Boolean(allowTailscale),
  });
}

export function isLocalProfileRequest(
  req: IncomingMessage,
  id: string,
  port: number,
  {
    allowLoopbackHost = false,
    allowTailnet = false,
    tailnetPort = 0,
    tailnetUsers,
  }: {
    allowLoopbackHost?: boolean;
    allowTailnet?: boolean;
    tailnetPort?: number;
    tailnetUsers?: ReadonlySet<string>;
  } = {},
) {
  const host = req.headers.host;
  const address = req.socket.remoteAddress;
  const loopbackHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address ?? "")) return false;
  if (allowTailnet && tailnetPort > 0 && req.socket.localPort === tailnetPort) {
    if ("cf-ray" in req.headers) return false;
    const tsUser = String(req.headers["tailscale-user-login"] ?? "").trim().toLowerCase();
    if (!tsUser) return false;
    if (tailnetUsers && tailnetUsers.size > 0 && !tailnetUsers.has(tsUser)) return false;
    return true;
  }
  if (["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "cf-ray"].some(key => key in req.headers)) {
    return false;
  }
  if ("tailscale-user-login" in req.headers) return false;
  return id === primary.id
    ? loopbackHosts.includes(host ?? "")
    : host === `${profileHost(id)}:${port}` || (allowLoopbackHost && loopbackHosts.includes(host ?? ""));
}

export function profileDirectory(
  profiles: Profile[],
  rootPort: number,
  current: string,
  home?: string,
  options: { includeConnectionDetails?: boolean; managedT3Available?: boolean } = {},
) {
  const { includeConnectionDetails = false, managedT3Available } = options;
  const entries: UserProfile[] = [{ ...(home ? personalProfile(home) : primary), port: rootPort }, ...profiles].map((p) => {
    const full = p as Partial<Profile>;
    return {
      id: p.id,
      name: p.name,
      url: profileUrl(p),
      port: p.port,
      ...(full.color && full.color !== "slate" ? { color: full.color } : {}),
      ...(full.avatar && full.avatar !== "initials" ? { avatar: full.avatar } : {}),
      ...(full.archived ? { archived: true } : {}),
      ...(full.managedT3 ? { managedT3: true, ...(full.managedT3Port ? { managedT3Port: full.managedT3Port } : {}) } : {}),
      ...(full.allowTailscale ? { allowTailscale: true } : {}),
      ...(includeConnectionDetails && p.id !== primary.id && !full.managedT3
        ? { t3Url: full.t3Url, ...(full.t3SecretsDir ? { t3SecretsDir: full.t3SecretsDir } : {}) }
        : {}),
    };
  });
  return {
    current,
    entries,
    ...(managedT3Available !== undefined ? { managedT3Available } : {}),
  };
}

function profileConfigChanged(a: Profile, b: Profile): boolean {
  return a.port !== b.port
    || a.t3Url !== b.t3Url
    || a.environmentId !== b.environmentId
    || a.t3SecretsDir !== b.t3SecretsDir
    || Boolean(a.managedT3) !== Boolean(b.managedT3)
    || a.managedT3Port !== b.managedT3Port
    || Boolean(a.allowTailscale) !== Boolean(b.allowTailscale);
}

/** Run each extra gateway in its own process, with only its own data and T3 credentials. */
export function startProfileGateways({ home, profiles, primaryPort, primaryT3Url, primaryT3SecretsDir = defaultT3SecretsDir(), staticDir }: {
  home: string; profiles: Profile[]; primaryPort: number; primaryT3Url: string; primaryT3SecretsDir?: string; staticDir: string;
}) {
  type Entry = {
    profile: Profile;
    child?: ChildProcess;
    timer?: ReturnType<typeof setTimeout>;
    healthyTimer?: ReturnType<typeof setTimeout>;
    restart?: boolean;
    failures: number;
    lastError: string | null;
    nextRetryAt: number | null;
    t3?: ReturnType<typeof createManagedT3Supervisor>;
  };
  const running = new Map<string, Entry>();
  const stopping = new Map<string, Promise<void>>();
  let stopped = false;
  const gateway = fileURLToPath(new URL("./gateway.mjs", import.meta.url));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|USER|LOGNAME|LANG|LC_.*|TZ|TMP(DIR)?|TEMP|SYSTEMROOT|SYSTEMDRIVE|COMSPEC|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_RUNTIME_DIR|NODE_EXTRA_CA_CERTS|THREEBOT_SANDBOX_.*|THREEBOT_TELEMETRY|DO_NOT_TRACK|THREEBOT_T3_BIN)$/i.test(key)));
  const wanted = (entry: Entry) => !stopped && running.get(entry.profile.id) === entry;

  function clearEntryTimers(entry: Entry) {
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = undefined; }
    if (entry.healthyTimer) { clearTimeout(entry.healthyTimer); entry.healthyTimer = undefined; }
    entry.nextRetryAt = null;
  }

  function schedule(entry: Entry) {
    if (!wanted(entry)) return;
    const idx = Math.min(Math.max(entry.failures - 1, 0), BACKOFF_MS.length - 1);
    const delayMs = BACKOFF_MS[idx];
    entry.nextRetryAt = Date.now() + delayMs;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      entry.nextRetryAt = null;
      void start(entry);
    }, delayMs);
    entry.timer.unref();
  }

  async function start(entry: Entry) {
    const { profile } = entry;
    try {
      const pendingStop = stopping.get(profile.id);
      if (pendingStop) await pendingStop;
      if (!wanted(entry)) return;
      // The default server can be offline while this profile starts.
      const personal = await environmentId(primaryT3Url).catch(() => null);
      if (!wanted(entry)) return;
      if (profile.t3Url === primaryT3Url || personal === profile.environmentId) throw new Error("The profile and default gateway point to the same T3 environment");
      const activeProfiles = [...running.values()].map(e => e.profile);
      assertNoSecretsOverlap(home, effectiveSecretsDir(home, profile), primaryT3SecretsDir, activeProfiles, profile.id);
      const dir = profileHome(home, profile.id);
      const t3 = {
        T3_URL: profile.t3Url, T3_TOKEN_FILE: path.join(dir, "t3-token"),
        THREEBOT_PROFILE_ENVIRONMENT: profile.environmentId, T3_SECRETS_DIR: effectiveSecretsDir(home, profile),
      };
      const child = spawn(process.execPath, [gateway], { stdio: ["ignore", "inherit", "inherit", "ipc"], env: {
        ...inherited, THREEBOT_HOME: dir, THREEBOT_PROFILE_ROOT: home, THREEBOT_PROFILE_ID: profile.id,
        THREEBOT_PROFILE_ROOT_PORT: String(primaryPort), HOST: "127.0.0.1", PORT: String(profile.port),
        ...t3, STATIC_DIR: staticDir,
        APP_URL: profileUrl(profile), BOT_MCP_URL: `http://127.0.0.1:${profile.port}/mcp/bot`,
        ...(profile.allowTailscale ? { THREEBOT_PROFILE_ALLOW_TAILSCALE: "1" } : {}),
      } });
      entry.child = child;
      entry.healthyTimer = setTimeout(() => {
        entry.healthyTimer = undefined;
        if (entry.child === child && wanted(entry)) {
          entry.failures = 0;
          entry.lastError = null;
        }
      }, HEALTHY_RESET_MS);
      entry.healthyTimer.unref();

      const onExit = (code?: number | null, signal?: NodeJS.Signals | null) => {
        if (entry.child !== child) return;
        entry.child = undefined;
        if (entry.healthyTimer) { clearTimeout(entry.healthyTimer); entry.healthyTimer = undefined; }
        if (!wanted(entry)) return;
        if (entry.restart) {
          entry.restart = false;
          entry.failures = 0;
          entry.lastError = null;
          entry.nextRetryAt = null;
          void start(entry);
        } else {
          entry.failures += 1;
          entry.lastError = signal
            ? `Profile gateway exited with signal ${signal}`
            : `Profile gateway exited with code ${code ?? 1}`;
          schedule(entry);
        }
      };
      child.once("exit", (code, signal) => onExit(code, signal));
      child.once("error", error => {
        console.error(`Threebot profile ${profile.id}:`, error.message);
        if (!child.pid) {
          entry.failures += 1;
          entry.lastError = error.message;
          onExit(1, null);
        }
      });
    } catch (error) {
      if (!wanted(entry)) return;
      entry.failures += 1;
      entry.lastError = error instanceof Error ? error.message : String(error);
      console.error(`Threebot profile ${profile.id}:`, entry.lastError);
      schedule(entry);
    }
  }

  function stopEntry(id: string, entry: Entry) {
    running.delete(id);
    clearEntryTimers(entry);
    const t3Stop = entry.t3?.stop().catch(() => {});
    const child = entry.child;
    if (child && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const done = new Promise<void>(resolve => {
        const fallback = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }, 2000);
        fallback.unref();
        child.once("exit", () => {
          clearTimeout(fallback);
          resolve();
        });
      }).then(() => t3Stop).finally(() => {
        if (stopping.get(id) === done) stopping.delete(id);
      });
      stopping.set(id, done);
      if (child.connected) child.disconnect();
      else child.kill();
    } else if (t3Stop) {
      const done = Promise.resolve(t3Stop).finally(() => {
        if (stopping.get(id) === done) stopping.delete(id);
      });
      stopping.set(id, done);
    }
  }

  function sync(nextProfiles: Profile[]) {
    const active = nextProfiles.filter(p => !p.archived);
    const byId = new Map(active.map(p => [p.id, p]));
    for (const [id, entry] of running) {
      const next = byId.get(id);
      if (!next || profileConfigChanged(entry.profile, next)) {
        stopEntry(id, entry);
      }
    }
    for (const profile of active) {
      if (running.has(profile.id)) continue;
      let t3Supervisor: ReturnType<typeof createManagedT3Supervisor> | undefined;
      let lastError: string | null = null;
      if (profile.managedT3 && profile.managedT3Port) {
        const t3Bin = findT3Binary();
        if (t3Bin) {
          t3Supervisor = createManagedT3Supervisor({
            t3Bin,
            profileId: profile.id,
            profileDir: profileHome(home, profile.id),
            port: profile.managedT3Port,
            secretsDir: effectiveSecretsDir(home, profile),
          });
          t3Supervisor.start();
        } else {
          lastError = "Managed local T3 Code binary (t3) not found on PATH";
        }
      }
      const entry: Entry = {
        profile,
        failures: 0,
        lastError,
        nextRetryAt: null,
        t3: t3Supervisor,
      };
      running.set(profile.id, entry);
      if (!lastError) void start(entry);
    }
  }

  sync(profiles);

  function reload(id: string) {
    const entry = running.get(id);
    if (!entry) return;
    if (entry.child) {
      entry.restart = true;
      if (entry.child.connected) entry.child.disconnect();
    } else if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.nextRetryAt = null;
      void start(entry);
    }
  }

  function restart(id: string) {
    const entry = running.get(id);
    if (!entry) return;
    clearEntryTimers(entry);
    entry.failures = 0;
    entry.lastError = null;
    if (!entry.t3 && entry.profile.managedT3 && entry.profile.managedT3Port) {
      const t3Bin = findT3Binary();
      if (!t3Bin) {
        entry.lastError = "Managed local T3 Code binary (t3) not found on PATH";
        return;
      }
      entry.t3 = createManagedT3Supervisor({
        t3Bin,
        profileId: entry.profile.id,
        profileDir: profileHome(home, entry.profile.id),
        port: entry.profile.managedT3Port,
        secretsDir: effectiveSecretsDir(home, entry.profile),
      });
      entry.t3.start();
    } else {
      entry.t3?.restart();
    }
    if (entry.child) {
      entry.restart = true;
      if (entry.child.connected) entry.child.disconnect();
      else entry.child.kill();
    } else {
      void start(entry);
    }
  }

  function status(): Record<string, ProfileGatewayDiagnostic> {
    const now = Date.now();
    const out: Record<string, ProfileGatewayDiagnostic> = {};
    for (const [id, entry] of running) {
      out[id] = {
        gatewayError: entry.lastError,
        retryInMs: entry.nextRetryAt !== null ? Math.max(0, entry.nextRetryAt - now) : null,
        ...(entry.t3
          ? { managedT3: entry.t3.status() }
          : entry.profile.managedT3
            ? { managedT3: { running: false, lastError: entry.lastError } }
            : {}),
      };
    }
    return out;
  }

  async function stopAndWait(id: string): Promise<void> {
    const entry = running.get(id);
    if (entry) stopEntry(id, entry);
    const pending = stopping.get(id);
    if (pending) await pending;
  }

  return { sync, reload, restart, status, stopAndWait, stop: () => { stopped = true; sync([]); } };
}
