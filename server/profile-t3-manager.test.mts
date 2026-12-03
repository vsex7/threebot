import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createManagedT3Supervisor,
  findT3Binary,
  pickManagedT3Port,
  provisionManagedT3,
} from "./profile-t3-manager.mts";

async function writeFakeT3Script(dir: string, { environmentId = "managed-test-env", token = "managed-token-123" } = {}) {
  const scriptPath = path.join(dir, "fake-t3.mjs");
  const source = `#!/usr/bin/env node
import http from "node:http";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function flag(name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const host = flag("--host") || "127.0.0.1";
  const dataDir = flag("--data-dir") || process.env.T3_DATA_DIR;
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, "started"), String(process.pid));

  const server = http.createServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ environmentId: ${JSON.stringify(environmentId)}, label: "Fake Managed T3", serverVersion: "1.0.0-test" }));
      return;
    }
    if (req.url === "/api/auth/session") {
      const auth = req.headers.authorization;
      const ok = auth === "Bearer " + ${JSON.stringify(token)};
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify({ authenticated: ok }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(port, host);
  const shutdown = () => { server.close(() => process.exit(0)); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") {
  const dataDir = flag("--data-dir") || process.env.T3_DATA_DIR;
  if (!dataDir || !existsSync(dataDir)) {
    console.error("missing data-dir");
    process.exit(1);
  }
  console.log(${JSON.stringify(token)});
} else {
  console.error("unknown command:", args.join(" "));
  process.exit(2);
}
`;
  await writeFile(scriptPath, source, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

async function waitFor(check: () => Promise<boolean> | boolean, message: string) {
  for (let i = 0; i < 60; i++) {
    if (await Promise.resolve(check()).catch(() => false)) return;
    await delay(100);
  }
  throw new Error(message);
}

test("findT3Binary honors THREEBOT_T3_BIN and PATH", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-find-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeBin = path.join(root, "t3");
  await writeFile(fakeBin, "#!/bin/sh\n", "utf8");

  assert.equal(findT3Binary({ THREEBOT_T3_BIN: fakeBin, PATH: "" }), fakeBin);
  assert.equal(findT3Binary({ THREEBOT_T3_BIN: path.join(root, "missing"), PATH: root }), null);
  assert.equal(findT3Binary({ PATH: root }), fakeBin);
  assert.equal(findT3Binary({ PATH: "", HOME: root }), null);
});

test("provisionManagedT3 creates directories, starts t3 serve, and issues a working token", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-provision-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-managed-1", token: "tok-managed-1" });
  const profileDir = path.join(root, "profiles", "work");
  const provisioned = await provisionManagedT3({ t3Bin: scriptPath, profileDir });

  try {
    assert.equal(provisioned.environmentId, "env-managed-1");
    assert.equal(provisioned.token, "tok-managed-1");
    assert.equal(provisioned.dataDir, path.join(profileDir, "t3-data"));
    assert.equal(provisioned.secretsDir, path.join(profileDir, "t3-secrets"));
    assert.equal(provisioned.t3Url, `http://127.0.0.1:${provisioned.port}`);

    const sessionRes = await fetch(`${provisioned.t3Url}/api/auth/session`, {
      headers: { authorization: `Bearer ${provisioned.token}` },
    });
    assert.equal(sessionRes.status, 200);
    assert.deepEqual(await sessionRes.json(), { authenticated: true });
  } finally {
    await provisioned.stop();
  }

  // Port should be released after stop().
  await assert.rejects(fetch(`${provisioned.t3Url}/.well-known/t3/environment`));
});

test("createManagedT3Supervisor starts, restarts, and stops managed t3 serve", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-supervisor-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-sup-1", token: "tok-sup-1" });
  const profileDir = path.join(root, "profiles", "sup");
  const port = await pickManagedT3Port();

  let readyCount = 0;
  const supervisor = createManagedT3Supervisor({
    t3Bin: scriptPath,
    profileId: "sup",
    profileDir,
    port,
    onReady: () => { readyCount += 1; },
  });

  t.after(() => supervisor.stop());

  supervisor.start();
  await waitFor(() => supervisor.status().running, "Managed T3 supervisor did not become running");
  assert.equal(supervisor.status().lastError, null);
  assert.equal(readyCount, 1);

  const pid1 = await readFile(path.join(profileDir, "t3-data", "started"), "utf8");
  supervisor.restart();
  await waitFor(async () => {
    const pid2 = await readFile(path.join(profileDir, "t3-data", "started"), "utf8").catch(() => "");
    return pid2 !== "" && pid2 !== pid1 && supervisor.status().running;
  }, "Managed T3 supervisor did not restart with a new PID");
  assert.equal(readyCount, 2);

  await supervisor.stop();
  assert.equal(supervisor.status().running, false);
});
