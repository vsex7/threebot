import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import WebSocket from "ws";
import { startFakeT3 } from "../scripts/fixture-t3.mts";
import { BACKUP_FORMAT, BACKUP_VERSION, type ProfileBackupBundle } from "./profile-backup.mts";
import {
  addLocalProfile,
  addProfile,
  editProfile,
  isLocalProfileRequest,
  profileConnections,
  readProfiles,
  removeProfile,
  startProfileGateways,
} from "./profiles.mts";

const gzipAsync = promisify(gzip);

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));

async function reservePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  return { port: (server.address() as AddressInfo).port, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

async function stop(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill();
  await closed;
}

function http(url: string, method = "GET", body?: object, headers: Record<string, string> = {}) {
  const target = new URL(url);
  return new Promise<{ status: number; body: any; cookie?: string }>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: target.port, path: target.pathname, method,
      headers: { host: target.host, ...(body ? { "content-type": "application/json" } : {}), ...headers } }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { data += chunk; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode!, body: JSON.parse(data), cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] }); }
        catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.setTimeout(2000, () => req.destroy(new Error("Gateway request timed out")));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function waitFor(check: () => Promise<boolean>, message: string) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await check().catch(() => false)) return;
    await delay(100);
  }
  throw new Error(message);
}

test("profile CLI and managed gateways isolate settings, bots, rooms, Vault, T3 connections, and login", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-profiles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Personal's token is its own, so any request carrying it to another environment is a leak.
  const PERSONAL_TOKEN = "fixture-personal";
  const seenByOthers: string[] = [];
  const watch = (request: { authorization?: string }) => { if (request.authorization) seenByOthers.push(request.authorization); };
  const t3Personal = await startFakeT3(root, 0, { environmentId: "test-personal", tokens: [PERSONAL_TOKEN] });
  let t3Work = await startFakeT3(root, 0, { environmentId: "test-work", observeRequest: watch });
  let personalOnline = true;
  const t3Lab = await startFakeT3(root, 0, { environmentId: "test-lab", observeRequest: watch });
  // Ports come out in order here; Work can't be Personal's next one, which Tailscale keeps.
  const reserved = await Promise.all([reservePort(), reservePort(), reservePort()]);
  await Promise.all(reserved.map(port => port.close()));
  // Three distinct ports in order: the lowest and highest are at least two apart.
  const [personal, , work] = reserved.sort((a, b) => a.port - b.port);
  const personalUrl = `http://127.0.0.1:${personal.port}`;
  const workUrl = `http://work.threebot.localhost:${work.port}`;
  const tokenPath = path.join(root, "input-token");
  await writeFile(tokenPath, "fixture-only\n");
  const env = {
    PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT,
    HOME: root, USERPROFILE: root, THREEBOT_HOME: root, PORT: String(personal.port),
    T3_URL: `http://127.0.0.1:${t3Personal.port}`, T3_TOKEN: PERSONAL_TOKEN,
    THREEBOT_TELEMETRY_URL: "http://127.0.0.1:9/v1/ping",
  };
  let gateway: ChildProcess | undefined;
  let logs = "";
  async function command(...args: string[]) {
    const child = spawn(process.execPath, [cli, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { output += String(chunk); });
    const [code] = await once(child, "close");
    return { code, output };
  }
  async function start({ profiles = true } = {}) {
    gateway = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
    gateway.stdout?.on("data", chunk => { logs += String(chunk); });
    gateway.stderr?.on("data", chunk => { logs += String(chunk); });
    if (profiles) await waitFor(async () => (await http(workUrl + "/api/health")).status === 200, "Work failed to start");
    else await waitFor(async () => (await http(personalUrl + "/api/health")).status === 200, "Personal failed to start");
  }

  try {
    const add = (url: string) => command("profile", "add", "work", "--name", "Work", "--port", String(work.port), "--t3-url", url, "--t3-token-file", tokenPath);
    const sameEnvironment = await add(env.T3_URL);
    assert.equal(sameEnvironment.code, 1);
    assert.match(sameEnvironment.output, /different T3 Code environment/);
    // Personal's Tailscale listener defaults to the next port, so a profile can't take it.
    const tailnetPort = await command("profile", "add", "work", "--name", "Work", "--port", String(personal.port + 1), "--t3-url", `http://127.0.0.1:${t3Work.port}`, "--t3-token-file", tokenPath);
    assert.equal(tailnetPort.code, 1);
    assert.match(tailnetPort.output, /unused profile port/);
    const added = await add(`http://127.0.0.1:${t3Work.port}`);
    assert.equal(added.code, 0, added.output);
    assert.equal(readProfiles(root, personal.port)[0]?.environmentId, "test-work");
    const manifest = await readFile(path.join(root, "profiles.json"), "utf8");
    assert.ok(!manifest.includes("fixture-only"));
    const listed = await command("profile", "list", "--json");
    const entries = JSON.parse(listed.output);
    assert.deepEqual(entries.map((p: { name: string }) => p.name), ["Personal", "Work"]);

    // Settings → Beta → User profiles starts off: the default profile ignores profiles.json entirely.
    await start({ profiles: false });
    assert.equal((await http(personalUrl + "/api/settings")).body.beta.profiles, false);
    assert.equal((await http(personalUrl + "/api/profiles")).body, null);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { name: "Lab" }, { origin: personalUrl })).status, 404);
    assert.equal((await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Home" }, { origin: personalUrl })).status, 404);
    assert.equal((await http(personalUrl + "/api/profile-connections")).status, 404);
    await delay(1000);
    assert.equal(await http(workUrl + "/api/health").catch(() => null), null, "Work started with the beta switch off");
    assert.equal(existsSync(path.join(root, "personal-profile.json")), false);
    assert.equal(existsSync(path.join(root, "profiles", "work", "bots")), false);

    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: true } })).status, 200);
    await waitFor(async () => (await http(workUrl + "/api/health")).status === 200, "Work didn't start when the beta switch went on");
    const personalProfiles = (await http(personalUrl + "/api/profiles")).body;
    assert.equal(personalProfiles.current, "personal");
    assert.equal(typeof personalProfiles.managedT3Available, "boolean");
    assert.deepEqual(personalProfiles.entries.map((p: { id: string; t3Url?: string }) => ({ id: p.id, t3Url: p.t3Url })), [
      { id: "personal", t3Url: undefined },
      { id: "work", t3Url: `http://127.0.0.1:${t3Work.port}` },
    ]);
    assert.deepEqual((await http(workUrl + "/api/profiles")).body, { current: "work", entries });
    assert.equal((await http(personalUrl + "/api/profiles", "GET", undefined, { "x-forwarded-for": "192.0.2.2" })).body, null);
    assert.equal((await http(`http://127.0.0.1:${work.port}/api/profiles`)).status, 403);
    assert.equal((await http(`http://127.0.0.1:${work.port}/mcp/bot`, "POST", {})).status, 401);
    assert.equal((await http(workUrl + "/api/access/tunnel", "POST", { on: true })).status, 403);
    assert.equal((await http(workUrl + "/api/settings", "PUT", { userName: "Unexpected" }, { origin: personalUrl })).status, 403);
    assert.equal((await http(personalUrl + "/t3/.well-known/t3/environment")).body.environmentId, "test-personal");
    assert.equal((await http(workUrl + "/t3/.well-known/t3/environment")).body.environmentId, "test-work");
    // There is no shared mode: a profile without its own T3 Code environment is refused.
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { name: "Research" }, { origin: personalUrl })).status, 400);
    assert.equal(readProfiles(root, personal.port).length, 1);

    const labSecretsDir = path.join(root, "lab-secrets");
    const labSettings = { name: "Lab", color: "purple", avatar: "code", t3Url: `http://127.0.0.1:${t3Lab.port}`, token: "fixture-only", t3SecretsDir: labSecretsDir };
    assert.equal((await http(personalUrl + "/api/profiles", "POST", labSettings, { origin: workUrl })).status, 403);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", labSettings, { origin: "http://localhost:9999" })).status, 403);
    assert.equal((await http(workUrl + "/api/profiles", "POST", labSettings)).status, 403);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { ...labSettings, t3SecretsDir: "relative/secrets" })).status, 400);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { ...labSettings, t3Url: env.T3_URL })).status, 400);
    // Personal's T3 Code leaves secret-card values in ~/.t3/userdata/secrets/files (HOME is root here).
    const personalSecrets = path.join(root, ".t3", "userdata", "secrets", "files");
    // The same folder through a symlink is the same folder.
    await mkdir(personalSecrets, { recursive: true });
    const linkedSecrets = path.join(root, "linked-secrets");
    await symlink(personalSecrets, linkedSecrets);
    for (const t3SecretsDir of [personalSecrets, path.join(personalSecrets, "nested"), path.join(root, ".t3"), linkedSecrets, path.join(linkedSecrets, "nested")]) {
      const refused = await http(personalUrl + "/api/profiles", "POST", { ...labSettings, t3SecretsDir }, { origin: personalUrl });
      assert.equal(refused.status, 400);
      assert.match(refused.body.error, /own T3 Code environment/);
    }
    // Pasting Personal's own token is refused before it's sent anywhere.
    const reused = await http(personalUrl + "/api/profiles", "POST", { ...labSettings, token: PERSONAL_TOKEN }, { origin: personalUrl });
    assert.equal(reused.status, 400);
    assert.match(reused.body.error, /own T3 Code environment/);
    const lab = await http(personalUrl + "/api/profiles", "POST", labSettings, { origin: personalUrl });
    assert.equal(lab.status, 201);
    const labEntry = lab.body.entries.find((p: { id: string }) => p.id === lab.body.created);
    assert.equal(labEntry.avatar, "code");
    assert.equal(labEntry.color, "purple");
    assert.equal(readProfiles(root, personal.port).find(p => p.id === "lab")?.t3SecretsDir, labSecretsDir);
    const labPort = Number(new URL(labEntry.url).port);
    assert.ok((labPort > personal.port + 1 && labPort <= personal.port + 205) || (personal.port > 65335 && labPort >= 3781));
    await waitFor(async () => (await http(labEntry.url + "/api/health")).status === 200, "New profile did not start");
    assert.equal((await http(labEntry.url + "/t3/.well-known/t3/environment")).body.environmentId, "test-lab");
    assert.equal((await http(labEntry.url + "/api/settings", "PUT", { userName: "Lab owner" })).status, 200);
    const details = await http(personalUrl + "/api/profile-connections");
    assert.equal(details.body.connections.personal.status, "connected");
    assert.equal(details.body.connections.lab.label, "Disposable local fixture (fake T3)");
    assert.equal(details.body.connections.lab.url, labSettings.t3Url);
    assert.equal(details.body.connections.lab.status, "connected");
    assert.equal(details.body.connections.lab.gateway, "available");
    assert.ok(!JSON.stringify(details.body).includes("fixture-only"));
    assert.ok(!JSON.stringify(details.body).includes(PERSONAL_TOKEN));
    assert.deepEqual(Object.keys((await http(labEntry.url + "/api/profile-connections")).body.connections), ["lab"]);
    assert.equal((await http(personalUrl + "/api/profile-connections", "GET", undefined, { "x-forwarded-for": "192.0.2.2" })).status, 403);
    const mismatched = await profileConnections({ home: root, profiles: [{ ...readProfiles(root, personal.port).find(p => p.id === "lab")!, t3Url: labSettings.t3Url, environmentId: "different" }],
      current: "personal", t3Url: env.T3_URL, token: env.T3_TOKEN });
    assert.equal(mismatched.lab?.status, "different-environment");
    const unused = await reservePort();
    await unused.close();
    const missingGateway = await profileConnections({ home: root,
      profiles: [{ ...readProfiles(root, personal.port).find(p => p.id === "lab")!, port: unused.port }],
      current: "personal", t3Url: env.T3_URL, token: env.T3_TOKEN });
    assert.deepEqual([missingGateway.lab?.status, missingGateway.lab?.gateway], ["connected", "unavailable"]);


    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { t3Token: "rejected" })).status, 400);
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { t3Token: PERSONAL_TOKEN })).status, 400);
    const labTokenPath = path.join(root, "profiles", "lab", "t3-token");
    assert.equal((await readFile(labTokenPath, "utf8")).trim(), "fixture-only");
    assert.equal((await http(labEntry.url + "/api/profiles/lab", "PATCH", { t3Token: "fixture-renewed" })).status, 403);
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { t3Token: "fixture-renewed" })).status, 200);
    assert.equal((await readFile(labTokenPath, "utf8")).trim(), "fixture-renewed");
    await waitFor(async () => (await http(labEntry.url + "/api/settings")).body.userName === "Lab owner", "Profile did not reconnect with its existing settings");
    assert.equal((await http(workUrl + "/api/health")).status, 200);

    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { name: "Research", color: "green", avatar: "star" })).status, 200);
    assert.equal((await http(labEntry.url + "/api/profiles")).body.entries.find((p: { id: string }) => p.id === "lab").name, "Research");
    const editWithToken = await http(personalUrl + "/api/profiles/lab", "PATCH", { name: "Research Two", t3Token: "fixture-renewed-2" });
    assert.equal(editWithToken.status, 200);
    assert.equal((await readFile(labTokenPath, "utf8")).trim(), "fixture-renewed-2");
    await waitFor(async () => (await http(labEntry.url + "/api/profiles")).body.entries.find((p: { id: string }) => p.id === "lab").name === "Research Two", "Lab did not reload after combined name+t3Token edit");
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { archived: true })).status, 200);
    await waitFor(async () => !(await http(labEntry.url + "/api/health").catch(() => null)), "Archived profile stayed open");
    assert.equal((await http(workUrl + "/api/profiles")).body.entries.find((p: { id: string }) => p.id === "lab").archived, true);
    assert.equal((await http(personalUrl + "/api/profile-connections")).body.connections.lab.status, "archived");
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { archived: false })).status, 200);
    await waitFor(async () => (await http(labEntry.url + "/api/health")).status === 200, "Restored profile did not start");
    assert.equal((await http(labEntry.url + "/api/settings")).body.userName, "Lab owner");
    assert.equal((await http(personalUrl + "/api/profiles/personal", "PATCH", { archived: true })).status, 400);
    const renamed = await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Home", avatar: "person" });
    assert.equal(renamed.body.entries[0].name, "Home");
    assert.equal((await http(workUrl + "/api/profiles")).body.entries[0].avatar, "person");

    const lockPath = path.join(root, "profiles.json.lock");
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await once(dead, "close");
    assert.ok(dead.pid);
    await writeFile(lockPath, JSON.stringify({ pid: dead.pid, createdAt: Date.now() }));
    const recovered = await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Home Recovered" });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.entries[0].name, "Home Recovered");
    assert.equal(existsSync(lockPath), false);
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    const blocked = await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Blocked" });
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error, /Another profile change is being saved/);
    await rm(lockPath, { force: true });

    assert.equal((await http(personalUrl + "/api/settings", "PUT", { userName: "Personal owner" })).status, 200);
    assert.equal((await http(workUrl + "/api/settings", "PUT", { userName: "Work owner" })).status, 200);
    assert.equal((await http(personalUrl + "/api/bots", "POST", { name: "Personal Bot" })).status, 200);
    assert.equal((await http(workUrl + "/api/bots", "POST", { name: "Work Bot" })).status, 200);
    assert.deepEqual((await http(personalUrl + "/api/bots")).body.bots.map((b: { name: string }) => b.name), ["Personal Bot"]);
    assert.deepEqual((await http(workUrl + "/api/bots")).body.bots.map((b: { name: string }) => b.name), ["Work Bot"]);

    assert.equal((await http(workUrl + "/api/bots", "POST", { name: "Work Helper" })).status, 200);
    const workBots = (await http(workUrl + "/api/bots")).body.bots;
    const newRoom = await http(workUrl + "/api/rooms", "POST", {
      name: "Work Room", members: workBots.map((b: { slug: string }) => b.slug),
    });
    assert.equal(newRoom.status, 201);
    assert.equal((await http(workUrl + "/api/rooms")).body.rooms[0]?.name, "Work Room");
    assert.deepEqual((await http(personalUrl + "/api/rooms")).body.rooms, []);
    assert.equal((await http(workUrl + "/api/vault", "POST", { type: "contact", title: "Work Contact", name: "Fixture" })).status, 200);
    assert.equal((await http(workUrl + "/api/vault")).body.items[0]?.title, "Work Contact");
    assert.deepEqual((await http(personalUrl + "/api/vault")).body.items, []);

    const password = await http(workUrl + "/api/access/password", "PUT", { password: "fixture-work-password" });
    assert.equal(password.status, 200);
    assert.ok(password.cookie);
    assert.equal((await http(workUrl + "/api/bots")).status, 401);
    assert.equal((await http(workUrl + "/api/bots", "GET", undefined, { cookie: password.cookie })).status, 200);
    assert.equal((await http(personalUrl + "/api/bots")).status, 200);

    // Switching the beta off stops every other profile and keeps their data for later.
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: false } })).status, 200);
    await waitFor(async () => !(await http(workUrl + "/api/health").catch(() => null)), "Work kept running with the beta switch off");
    assert.equal((await http(personalUrl + "/api/profiles")).body, null);
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: true } })).status, 200);
    await waitFor(async () => (await http(workUrl + "/api/health")).status === 200, "Work didn't come back with the beta switch on");
    // Off and straight back on: the old gateway exits before its replacement takes the port.
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: false } })).status, 200);
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: true } })).status, 200);
    await waitFor(async () => (await http(workUrl + "/api/health")).status === 200, "Work didn't survive a quick off and on");
    assert.equal((await http(workUrl + "/api/settings", "GET", undefined, { cookie: password.cookie })).body.userName, "Work owner");

    await stop(gateway);
    await waitFor(async () => !(await http(workUrl + "/api/health").catch(() => null)), "Work survived the main gateway shutdown");
    await start();
    assert.equal((await http(personalUrl + "/api/settings")).body.userName, "Personal owner");
    assert.equal((await http(workUrl + "/api/settings", "GET", undefined, { cookie: password.cookie })).body.userName, "Work owner");
    assert.equal((await http(workUrl + "/api/rooms", "GET", undefined, { cookie: password.cookie })).body.rooms[0]?.name, "Work Room");
    assert.equal((await http(workUrl + "/api/vault", "GET", undefined, { cookie: password.cookie })).body.items[0]?.title, "Work Contact");

    // Regression: restart all gateways with the default T3 server down. Work still uses its own T3.
    await stop(gateway);
    await t3Personal.close();
    personalOnline = false;
    await start();
    const availability = (await http(personalUrl + "/api/profile-connections")).body.connections;
    assert.equal(availability.personal.status, "offline");
    assert.deepEqual([availability.work.status, availability.work.gateway], ["connected", "available"]);
    const workHeaders = { cookie: password.cookie };
    assert.equal((await http(workUrl + "/t3/.well-known/t3/environment", "GET", undefined, workHeaders)).body.environmentId, "test-work");

    // Regression: another environment appears at Work's address while its gateway stays running.
    const workPort = t3Work.port;
    await t3Work.close();
    const replacement: { path: string; credentialed: boolean }[] = [];
    t3Work = await startFakeT3(root, workPort, { environmentId: "replacement", observeRequest: request => replacement.push(request) });
    const status = (await http(personalUrl + "/api/profile-connections")).body.connections.work;
    assert.equal(status.status, "different-environment");
    assert.equal(status.gateway, "available");
    assert.equal((await http(workUrl + "/t3/api/auth/session", "GET", undefined, workHeaders)).status, 409);
    assert.equal((await http(workUrl + "/t3/api/auth/websocket-ticket/rpc", "POST", {}, workHeaders)).status, 409);
    assert.equal((await http(workUrl + "/api/adoptable-projects", "GET", undefined, workHeaders)).status, 409);
    const wsStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${work.port}/t3/ws`, { headers: { ...workHeaders, host: new URL(workUrl).host } });
      ws.once("error", reject);
      ws.once("unexpected-response", (_, response) => { response.resume(); resolve(response.statusCode!); });
      ws.once("open", () => { ws.close(); reject(new Error("Replacement environment accepted a WebSocket")); });
    });
    assert.equal(wsStatus, 409);
    assert.ok(replacement.length > 0);
    assert.deepEqual(replacement.filter(entry => entry.credentialed), []);
    assert.deepEqual([...new Set(replacement.map(entry => entry.path))], ["/.well-known/t3/environment"]);

    await t3Work.close();
    t3Work = await startFakeT3(root, workPort, { environmentId: "test-work" });
    assert.equal((await http(workUrl + "/t3/api/auth/session", "GET", undefined, workHeaders)).body.authenticated, true);
    assert.ok(seenByOthers.length > 0, "the other environments saw no credentialed requests");
    assert.ok(!seenByOthers.some(value => value.includes(PERSONAL_TOKEN)), "Personal's T3 token reached another profile's T3 Code");

    // P0: Mutual t3SecretsDir overlap guard across additional profiles (cannot overlap Lab's secrets dir).
    const overlapExtra = await http(personalUrl + "/api/profiles", "POST", {
      name: "Overlap",
      t3Url: `http://127.0.0.1:${t3Lab.port}`,
      token: "fixture-only",
      t3SecretsDir: path.join(labSecretsDir, "nested"),
    }, { origin: personalUrl });
    assert.equal(overlapExtra.status, 400);
    assert.match(overlapExtra.body.error, /overlap/i);

    // P0: Edit connection settings (port, t3SecretsDir) + manual restart + permanent DELETE for archived profile.
    const nextLabPortReserve = await reservePort();
    await nextLabPortReserve.close();
    const newLabSecretsDir = path.join(root, "lab-secrets-2");
    const editedLab = await http(personalUrl + "/api/profiles/lab", "PATCH", {
      port: nextLabPortReserve.port,
      t3SecretsDir: newLabSecretsDir,
    }, { origin: personalUrl });
    assert.equal(editedLab.status, 200);
    const updatedLabEntry = editedLab.body.entries.find((p: { id: string }) => p.id === "lab");
    assert.equal(updatedLabEntry.port, nextLabPortReserve.port);
    assert.equal(updatedLabEntry.t3SecretsDir, newLabSecretsDir);
    await waitFor(async () => (await http(updatedLabEntry.url + "/api/health")).status === 200, "Lab did not restart on new port");

    const restartedLab = await http(personalUrl + "/api/profiles/lab/restart", "POST", {}, { origin: personalUrl });
    assert.equal(restartedLab.status, 200);
    await waitFor(async () => (await http(updatedLabEntry.url + "/api/health")).status === 200, "Lab did not come back after manual restart");

    // Non-archived profile cannot be deleted.
    assert.equal((await http(personalUrl + "/api/profiles/lab", "DELETE", undefined, { origin: personalUrl })).status, 400);
    // Archive then permanently delete.
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { archived: true }, { origin: personalUrl })).status, 200);
    await waitFor(async () => !(await http(updatedLabEntry.url + "/api/health").catch(() => null)), "Archived Lab stayed open");
    const deletedLab = await http(personalUrl + "/api/profiles/lab", "DELETE", undefined, { origin: personalUrl });
    assert.equal(deletedLab.status, 200);
    assert.equal(deletedLab.body.entries.some((p: { id: string }) => p.id === "lab"), false);
    assert.equal(existsSync(path.join(root, "profiles", "lab")), false);

    // P2: Export / import backup bundle over HTTP.
    const exportRes = await new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      const target = new URL(personalUrl + "/api/profiles/work/export");
      const req = request({ hostname: "127.0.0.1", port: target.port, path: target.pathname, method: "GET", headers: { host: target.host } }, res => {
        const chunks: Buffer[] = [];
        res.on("data", c => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(exportRes.status, 200);
    assert.ok(exportRes.body.length > 20);
    const importRes = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const target = new URL(personalUrl + "/api/profiles/work/import");
      const req = request({
        hostname: "127.0.0.1", port: target.port, path: target.pathname, method: "POST",
        headers: { host: target.host, origin: personalUrl, "content-type": "application/gzip" },
      }, res => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", c => { data += c; });
        res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(data) }));
      });
      req.on("error", reject);
      req.end(exportRes.body);
    });
    assert.equal(importRes.status, 200);
    assert.equal(importRes.body.ok, true);
    assert.ok(Array.isArray(importRes.body.restored));
    await waitFor(async () => (await http(workUrl + "/api/health")).status === 200, "Work did not reload after import");

    // Personal live import rejects bundles containing threebot.db with HTTP 409.
    const dbEntryContent = Buffer.from("SQLite format 3\0").toString("base64");
    const dbSha = await import("node:crypto").then(c => c.createHash("sha256").update(Buffer.from("SQLite format 3\0")).digest("hex"));
    const dbChecksum = await import("node:crypto").then(c => c.createHash("sha256").update(`bots/.botapp/threebot.db:${dbSha}:${dbEntryContent.length}`).digest("hex"));
    const dbBundle: ProfileBackupBundle = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: new Date().toISOString(),
      profileId: "work",
      includeVault: false,
      includeVaultKey: false,
      files: [{ path: "bots/.botapp/threebot.db", encoding: "base64", sha256: dbSha, content: dbEntryContent }],
      checksum: dbChecksum,
    };
    const dbGz = await gzipAsync(Buffer.from(JSON.stringify(dbBundle)));
    const personalDbImport = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const target = new URL(personalUrl + "/api/profiles/personal/import");
      const req = request({
        hostname: "127.0.0.1", port: target.port, path: target.pathname, method: "POST",
        headers: { host: target.host, origin: personalUrl, "content-type": "application/gzip" },
      }, res => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", c => { data += c; });
        res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(data) }));
      });
      req.on("error", reject);
      req.end(dbGz);
    });
    assert.equal(personalDbImport.status, 409);
    assert.match(personalDbImport.body.error, /threebot\.db/);

    // P2: Opt-in allowTailscale on secondary profile (unlocks Tailscale access flag while keeping Cloudflare 403).
    assert.equal((await http(workUrl + "/api/access", "GET", undefined, workHeaders)).body.tailscaleAllowed, false);
    assert.equal((await http(personalUrl + "/api/profiles/work", "PATCH", { allowTailscale: true }, { origin: personalUrl })).status, 200);
    await waitFor(async () => (await http(workUrl + "/api/access", "GET", undefined, workHeaders).catch(() => null))?.body?.tailscaleAllowed === true, "Work did not enable tailscaleAllowed");
    assert.equal((await http(workUrl + "/api/access/tunnel", "POST", { on: true }, workHeaders)).status, 403);

    // P0: CLI subcommands (status, archive, restore, remove).
    const cliStatus = await command("profile", "status", "--json");
    assert.equal(cliStatus.code, 0, cliStatus.output);
    const cliArchive = await command("profile", "archive", "work");
    assert.equal(cliArchive.code, 0, cliArchive.output);
    await waitFor(async () => !(await http(workUrl + "/api/health").catch(() => null)), "CLI archive did not stop Work via SIGHUP");
    const cliRestore = await command("profile", "restore", "work");
    assert.equal(cliRestore.code, 0, cliRestore.output);
    await waitFor(async () => (await http(workUrl + "/api/health")).status === 200, "CLI restore did not restart Work via SIGHUP");

    // P1: Managed local T3 Code environment via THREEBOT_T3_BIN.
    const fakeT3Bin = path.join(root, "fake-t3-bin.mjs");
    const fixtureT3Path = fileURLToPath(new URL("../scripts/fixture-t3.mts", import.meta.url));
    await writeFile(fakeT3Bin, `#!/usr/bin/env node
import { existsSync, mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
if (args.includes("--data-dir") || args.includes("--url")) process.exit(2);
if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const baseDir = flag("--base-dir");
  if (!baseDir || !args.includes("--no-browser")) process.exit(2);
  mkdirSync(baseDir, { recursive: true });
  const { startFakeT3 } = await import(${JSON.stringify(fixtureT3Path)});
  const srv = await startFakeT3(baseDir, port, { environmentId: "managed-e2e-env", tokens: ["managed-e2e-token"] });
  process.on("SIGTERM", () => srv.close().then(() => process.exit(0)));
  process.on("SIGINT", () => srv.close().then(() => process.exit(0)));
} else if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") {
  const baseDir = flag("--base-dir");
  const ttl = flag("--ttl");
  if (!baseDir || !existsSync(baseDir) || !ttl || !args.includes("--token-only")) process.exit(1);
  console.log("managed-e2e-token");
}
`, "utf8");
    await import("node:fs/promises").then(fs => fs.chmod(fakeT3Bin, 0o755));
    await stop(gateway);
    const managedGateway = spawn(process.execPath, [cli, "serve"], {
      env: { ...env, THREEBOT_T3_BIN: fakeT3Bin },
      stdio: ["ignore", "pipe", "pipe"],
    });
    gateway = managedGateway;
    managedGateway.stdout?.on("data", chunk => { logs += String(chunk); });
    managedGateway.stderr?.on("data", chunk => { logs += String(chunk); });
    await waitFor(async () => (await http(personalUrl + "/api/health")).status === 200, "Gateway with THREEBOT_T3_BIN failed to start");

    const dirWithT3 = (await http(personalUrl + "/api/profiles")).body;
    assert.equal(dirWithT3.managedT3Available, true);
    const createdManaged = await http(personalUrl + "/api/profiles", "POST", {
      name: "Managed",
      color: "blue",
      avatar: "work",
      managedT3: true,
    }, { origin: personalUrl });
    assert.equal(createdManaged.status, 201, JSON.stringify(createdManaged.body));
    const managedEntry = createdManaged.body.entries.find((p: { id: string }) => p.id === createdManaged.body.created);
    assert.equal(managedEntry.managedT3, true);
    assert.equal(typeof managedEntry.managedT3Port, "number");
    assert.equal(managedEntry.t3Url, undefined);
    await waitFor(async () => (await http(managedEntry.url + "/api/health")).status === 200, "Managed profile gateway failed to start");
    assert.equal((await http(managedEntry.url + "/t3/.well-known/t3/environment")).body.environmentId, "managed-e2e-env");
    await waitFor(async () => {
      const conns = (await http(personalUrl + "/api/profile-connections")).body.connections;
      return conns.managed?.status === "connected" && conns.managed?.gateway === "available" && conns.managed?.managedT3?.running === true;
    }, "Managed profile connection did not report running managedT3");

  } catch (error) {
    t.diagnostic(logs);
    throw error;
  } finally {
    await stop(gateway);
    await Promise.all([personalOnline ? t3Personal.close() : undefined, t3Work.close(), t3Lab.close()]);
  }
});

function fakeReq(headers: Record<string, string>, { remoteAddress = "127.0.0.1", localPort = 3782 } = {}): IncomingMessage {
  return {
    headers,
    socket: { remoteAddress, localPort },
  } as unknown as IncomingMessage;
}

test("isLocalProfileRequest allows Tailscale Serve forwarded headers on tailnetPort and rejects cf-ray/wrong user/non-tailnet", () => {
  const tailnetUsers = new Set(["alice@example.com"]);
  const opts = { allowTailnet: true, tailnetPort: 3783, tailnetUsers };

  assert.equal(
    isLocalProfileRequest(
      fakeReq({
        host: "work.ts.net",
        "x-forwarded-for": "100.64.0.10",
        "x-forwarded-host": "work.ts.net",
        "x-forwarded-proto": "https",
        "tailscale-user-login": "Alice@example.com",
      }, { localPort: 3783 }),
      "work",
      3782,
      opts,
    ),
    true,
  );

  // cf-ray is still rejected inside allowTailnet.
  assert.equal(
    isLocalProfileRequest(
      fakeReq({
        host: "work.ts.net",
        "x-forwarded-for": "100.64.0.10",
        "cf-ray": "abc123",
        "tailscale-user-login": "alice@example.com",
      }, { localPort: 3783 }),
      "work",
      3782,
      opts,
    ),
    false,
  );

  // Wrong tailnet user or missing login is rejected.
  assert.equal(
    isLocalProfileRequest(
      fakeReq({
        host: "work.ts.net",
        "x-forwarded-for": "100.64.0.10",
        "tailscale-user-login": "bob@example.com",
      }, { localPort: 3783 }),
      "work",
      3782,
      opts,
    ),
    false,
  );

  // Wrong localPort is rejected even with valid tailscale headers.
  assert.equal(
    isLocalProfileRequest(
      fakeReq({
        host: "work.threebot.localhost:3782",
        "x-forwarded-for": "100.64.0.10",
        "tailscale-user-login": "alice@example.com",
      }, { localPort: 3782 }),
      "work",
      3782,
      opts,
    ),
    false,
  );

  // Non-tailnet requests still reject x-forwarded-* headers.
  assert.equal(
    isLocalProfileRequest(
      fakeReq({
        host: "work.threebot.localhost:3782",
        "x-forwarded-for": "100.64.0.10",
      }, { localPort: 3782 }),
      "work",
      3782,
      { allowTailnet: false },
    ),
    false,
  );
});

test("profile port reservation rejects Tailscale +1 collisions in both directions", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-profile-ports-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const t3Primary = await startFakeT3(root, 0, { environmentId: "env-primary", tokens: ["tok-primary"] });
  const t3A = await startFakeT3(root, 0, { environmentId: "env-a", tokens: ["tok-a"] });
  const t3B = await startFakeT3(root, 0, { environmentId: "env-b", tokens: ["tok-b"] });
  const t3C = await startFakeT3(root, 0, { environmentId: "env-c", tokens: ["tok-c"] });
  t.after(async () => { await Promise.all([t3Primary.close(), t3A.close(), t3B.close(), t3C.close()]); });

  // Reserve a block of consecutive free ports: base, base+1, base+2, base+3, base+4, base+5.
  const baseServer = createServer().listen(0, "127.0.0.1");
  await once(baseServer, "listening");
  const primaryPort = (baseServer.address() as AddressInfo).port;
  await new Promise<void>(resolve => baseServer.close(() => resolve()));

  // Use high offset ports to minimize collision chance with ephemeral ports.
  const p1 = primaryPort + 10;
  const p2 = primaryPort + 20;

  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
    primaryToken: "tok-primary",
    id: "alpha",
    name: "Alpha",
    port: p1,
    t3Url: `http://127.0.0.1:${t3A.port}`,
    token: "tok-a",
    allowTailscale: true,
  });

  // Choosing p1 + 1 for Beta must fail because Alpha reserves p1 + 1 for Tailscale.
  await assert.rejects(
    addProfile({
      home: root,
      primaryPort,
      primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
      primaryToken: "tok-primary",
      id: "beta",
      name: "Beta",
      port: p1 + 1,
      t3Url: `http://127.0.0.1:${t3B.port}`,
      token: "tok-b",
    }),
    /unused profile port/,
  );

  // Place Beta at p2 (no Tailscale).
  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
    primaryToken: "tok-primary",
    id: "beta",
    name: "Beta",
    port: p2,
    t3Url: `http://127.0.0.1:${t3B.port}`,
    token: "tok-b",
  });

  // Vice versa: placing Gamma at p2 - 1 with allowTailscale: true must fail because (p2 - 1) + 1 === p2.
  await assert.rejects(
    addProfile({
      home: root,
      primaryPort,
      primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
      primaryToken: "tok-primary",
      id: "gamma",
      name: "Gamma",
      port: p2 - 1,
      t3Url: `http://127.0.0.1:${t3C.port}`,
      token: "tok-c",
      allowTailscale: true,
    }),
    /unused profile port/,
  );

  // editProfile also blocks moving Beta onto p1 + 1 or enabling allowTailscale at p2 - 1.
  await assert.rejects(
    editProfile(root, primaryPort, "beta", { port: p1 + 1 }),
    /unused profile port/,
  );
  await assert.rejects(
    editProfile(root, primaryPort, "alpha", { port: p2 - 1, allowTailscale: true }),
    /unused profile port/,
  );

  // addLocalProfile with allowTailscale: true skips primaryPort + 2 if primaryPort + 3 is occupied.
  const blocker = await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
    primaryToken: "tok-primary",
    id: "blocker",
    name: "Blocker",
    port: primaryPort + 3,
    t3Url: `http://127.0.0.1:${t3C.port}`,
    token: "tok-c",
  });
  assert.equal(blocker.port, primaryPort + 3);
  await editProfile(root, primaryPort, "blocker", { archived: true });
  await removeProfile(root, primaryPort, "blocker");

  // Re-add blocker at primaryPort + 3, then addLocalProfile(allowTailscale: true) for gamma;
  // candidate primaryPort + 2 has +1 = primaryPort + 3 (taken), so it must NOT pick primaryPort + 2.
  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
    primaryToken: "tok-primary",
    id: "blocker",
    name: "Blocker",
    port: primaryPort + 3,
    t3Url: `http://127.0.0.1:${t3C.port}`,
    token: "tok-c",
  });
  const t3D = await startFakeT3(root, 0, { environmentId: "env-d", tokens: ["tok-d"] });
  t.after(() => t3D.close());
  const localTail = await addLocalProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
    primaryToken: "tok-primary",
    name: "Gamma Local",
    color: undefined,
    avatar: undefined,
    t3Url: `http://127.0.0.1:${t3D.port}`,
    token: "tok-d",
    allowTailscale: true,
  });
  assert.notEqual(localTail.port, primaryPort + 2);
  assert.notEqual(localTail.port, primaryPort + 3);
  assert.notEqual(localTail.port + 1, primaryPort + 3);
});

test("editProfile updates t3Token alongside name without changing t3Url", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-edit-token-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const t3Primary = await startFakeT3(root, 0, { environmentId: "env-p", tokens: ["tok-p"] });
  const t3Work = await startFakeT3(root, 0, { environmentId: "env-w", tokens: ["tok-old", "tok-new"] });
  t.after(async () => { await Promise.all([t3Primary.close(), t3Work.close()]); });

  const portRes = await reservePort();
  const primaryPort = portRes.port;
  await portRes.close();
  const workPortRes = await reservePort();
  const workPort = workPortRes.port;
  await workPortRes.close();

  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
    primaryToken: "tok-p",
    id: "work",
    name: "Work",
    port: workPort,
    t3Url: `http://127.0.0.1:${t3Work.port}`,
    token: "tok-old",
  });

  const updated = await editProfile(
    root,
    primaryPort,
    "work",
    { name: "Renamed", t3Token: "tok-new" },
    { primaryT3Url: `http://127.0.0.1:${t3Primary.port}`, primaryToken: "tok-p" },
  );
  assert.equal(updated?.name, "Renamed");
  assert.equal(updated?.t3Url, `http://127.0.0.1:${t3Work.port}`);
  const storedToken = (await readFile(path.join(root, "profiles", "work", "t3-token"), "utf8")).trim();
  assert.equal(storedToken, "tok-new");

  // Flipping allowTailscale from true to false triggers best-effort Tailscale cleanup and disables access.json tailscale state.
  await editProfile(root, primaryPort, "work", { allowTailscale: true });
  const accessDir = path.join(root, "profiles", "work", "bots", ".botapp");
  await mkdir(accessDir, { recursive: true });
  await writeFile(
    path.join(accessDir, "access.json"),
    JSON.stringify({ tailscale: { enabled: true, port: workPort + 1, httpsPort: 8443, users: ["alice@example.com"] } }),
  );
  await editProfile(root, primaryPort, "work", { allowTailscale: false });
  const savedAccess = JSON.parse(await readFile(path.join(accessDir, "access.json"), "utf8"));
  assert.equal(savedAccess.tailscale?.enabled, false);
});

test("startProfileGateways reports missing managed t3 binary in status and stopAndWait resolves cleanly", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-missing-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const prevPath = process.env.PATH;
  const prevBin = process.env.THREEBOT_T3_BIN;
  process.env.PATH = "";
  process.env.THREEBOT_T3_BIN = path.join(root, "missing-t3");
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevBin === undefined) delete process.env.THREEBOT_T3_BIN;
    else process.env.THREEBOT_T3_BIN = prevBin;
  });

  const mgr = startProfileGateways({
    home: root,
    profiles: [{
      id: "managed",
      name: "Managed",
      port: 14780,
      t3Url: "http://127.0.0.1:14781",
      environmentId: "env-managed",
      managedT3: true,
      managedT3Port: 14781,
    }],
    primaryPort: 14770,
    primaryT3Url: "http://127.0.0.1:14771",
    staticDir: root,
  });
  t.after(() => mgr.stop());

  const diag = mgr.status().managed;
  assert.equal(diag?.gatewayError, "Managed local T3 Code binary (t3) not found on PATH");
  assert.deepEqual(diag?.managedT3, {
    running: false,
    lastError: "Managed local T3 Code binary (t3) not found on PATH",
  });

  await mgr.stopAndWait("managed");
  assert.equal(mgr.status().managed, undefined);
});
