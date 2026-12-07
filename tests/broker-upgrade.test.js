import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp, readdir, rm} from "node:fs/promises";
import http from "node:http";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";

function waitForText(stream, pattern, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${pattern}; output=${text}`));
    }, timeoutMs);
    function onData(chunk) {
      text += chunk.toString("utf8");
      if (!pattern.test(text)) return;
      cleanup();
      resolve(text);
    }
    function cleanup() {
      clearTimeout(timer);
      stream.off("data", onData);
    }
    stream.on("data", onData);
  });
}

test("a newer Adapter makes an older shared Broker exit for replacement", async (t) => {
  const port = 20000 + Math.floor(Math.random() * 1000);
  const stateDirectory = await mkdtemp(
    path.join(tmpdir(), "mediaclaw-broker-upgrade-"),
  );
  t.after(() => rm(stateDirectory, {recursive: true, force: true}));
  const broker = spawn(
    process.execPath,
    [path.resolve("plugins/mediaclaw/scripts/broker-server.mjs")],
    {
      env: {
        ...process.env,
        MEDIACLAW_AGENT_PORT: String(port),
        MEDIACLAW_AGENT_STATE_DIR: stateDirectory,
        // Exercise a real older runtime independently of the candidate version.
        MEDIACLAW_AGENT_RUNTIME_VERSION: "0.3.1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => broker.kill("SIGTERM"));
  await waitForText(broker.stderr, /shared Agent Broker listening/);

  // An unsupported adapter must be rejected before identity creation or restart logic.
  for (const hostKey of ["windsurf", "future-agent"]) {
    const rejected = await fetch(`http://127.0.0.1:${port}/v1/adapters/register`, {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({hostKey, adapterVersion: "99.0.0", instanceId: "unsupported-adapter"}),
    });
    assert.equal(rejected.status, 403);
    const result = await rejected.json();
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "UNSUPPORTED_AGENT_HOST");
    assert.equal(result.token, undefined);
    assert.equal(result.restartRequired, undefined);
  }
  assert.deepEqual(await readdir(path.join(stateDirectory, "hosts")).catch(() => []), []);

  const exited = new Promise((resolve) => broker.once("exit", resolve));
  const response = await fetch(
    `http://127.0.0.1:${port}/v1/adapters/register`,
    {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({
        hostKey: "codex",
        displayName: "Future MediaClaw Agent",
        adapterVersion: "0.3.2",
        instanceId: "future-adapter",
      }),
    },
  );
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.restartRequired, true);
  assert.equal(body.error.code, "BROKER_RESTART_REQUIRED");
  assert.equal(body.brokerVersion, "0.3.1");
  assert.equal(body.adapterVersion, "0.3.2");

  const exitCode = await Promise.race([
    exited,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Broker did not exit for upgrade")), 2_000),
    ),
  ]);
  assert.equal(exitCode, 0);
});

test("a newly added host adapter upgrades an older Broker that returns UNSUPPORTED_AGENT_HOST", async (t) => {
  const port = 21000 + Math.floor(Math.random() * 1000);
  const stateDirectory = await mkdtemp(
    path.join(tmpdir(), "mediaclaw-legacy-host-upgrade-"),
  );
  t.after(() => rm(stateDirectory, {recursive: true, force: true}));

  const seenRegistrations = [];
  const legacyBroker = http.createServer((request, response) => {
    if (request.url === "/health") {
      response.writeHead(200, {"content-type": "application/json"});
      response.end(JSON.stringify({ok: true, service: "mediaclaw-agent-broker"}));
      return;
    }
    if (request.url === "/v1/adapters/register" && request.method === "POST") {
      let raw = "";
      request.on("data", (chunk) => { raw += chunk; });
      request.on("end", () => {
        const body = JSON.parse(raw || "{}");
        seenRegistrations.push(body.hostKey);
        if (body.hostKey === "gemini-desktop") {
          response.writeHead(403, {"content-type": "application/json"});
          response.end(JSON.stringify({
            ok: false,
            error: {code: "UNSUPPORTED_AGENT_HOST", message: "当前 Agent 宿主不受支持"},
          }));
          return;
        }
        if (body.hostKey === "codex") {
          response.writeHead(409, {"content-type": "application/json"});
          response.end(JSON.stringify({
            ok: false,
            restartRequired: true,
            error: {code: "BROKER_RESTART_REQUIRED", message: "MediaClaw Broker 0.4.3 正在切换到 0.4.4"},
          }));
          setTimeout(() => legacyBroker.close(), 20);
          return;
        }
        response.writeHead(400, {"content-type": "application/json"});
        response.end(JSON.stringify({ok: false, error: {code: "BAD_REQUEST"}}));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => legacyBroker.listen(port, "127.0.0.1", resolve));
  t.after(() => legacyBroker.close());

  const adapter = spawn(
    process.execPath,
    [path.resolve("plugins/mediaclaw/scripts/mcp-server.mjs"), "--host", "gemini-desktop"],
    {
      env: {
        ...process.env,
        MEDIACLAW_AGENT_PORT: String(port),
        MEDIACLAW_AGENT_STATE_DIR: stateDirectory,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  t.after(() => adapter.kill("SIGTERM"));
  // Clean up any spawned replacement Broker listening on our isolated test port.
  t.after(async () => {
    try {
      await fetch(`http://127.0.0.1:${port}/v1/adapters/register`, {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({hostKey: "codex", adapterVersion: "99.0.0", instanceId: "test-cleanup"}),
      });
    } catch {}
  });

  adapter.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: {name: "gemini-desktop-test", version: "1.0.0"},
      },
    })}\n`,
  );
  const initLine = await waitForText(adapter.stdout, /"id":1/, 10_000);
  const initResponse = JSON.parse(initLine.trim().split("\n")[0]);
  assert.equal(initResponse.error, undefined);
  assert.equal(initResponse.result?.serverInfo?.name, "mediaclaw-agent-adapter");
  assert.deepEqual(seenRegistrations, ["gemini-desktop", "codex"]);
});
