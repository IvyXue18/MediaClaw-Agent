import assert from "node:assert/strict";
import {spawn, spawnSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import packageJson from "../package.json" with {type: "json"};

// Runs this package on the pinned Bun engine through the platform launcher and checks MCP, the
// shared Broker and the browser WebSocket transport end to end. The adapter starts the way WorkBuddy
// starts it: from the plugin's root .mcp.json, its plugin-root token expanded, in a working folder
// outside the plugin, and with a Claude Code marker inherited from the environment. MEDIACLAW_AGENT_ENGINE_HOME may
// point at an engine installed earlier (the launcher smoke leaves one); otherwise it is downloaded.
const pluginRoot = path.resolve("plugins/mediaclaw");
const engine = JSON.parse(await readFile(path.join(pluginRoot, "contracts/bun-engine.json"), "utf8"));
const isMusl = process.platform === "linux" && (
  await readFile("/etc/alpine-release", "utf8").then(() => true).catch(() => false)
);
const platformKey = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}${isMusl ? "-musl" : ""}`;
const stateDirectory = await mkdtemp(path.join(os.tmpdir(), "mediaclaw-agent-smoke-"));
const engineHome = process.env.MEDIACLAW_AGENT_ENGINE_HOME || path.join(stateDirectory, "engine");
const server = JSON.parse(await readFile(path.join(pluginRoot, ".mcp.json"), "utf8")).mcpServers.mediaclaw;
const launcher = path.normalize(server.command.replaceAll("${CODEBUDDY_PLUGIN_ROOT}", pluginRoot));
const expectedHost = "workbuddy";
assert.equal(server.env?.MEDIACLAW_AGENT_HOST, expectedHost);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForBrokerHealth(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      const body = await response.json();
      if (response.ok && body?.service === "mediaclaw-agent-broker") {
        return body;
      }
    } catch (error) {
      lastError = error;
    }
    await delay(50);
  }
  throw new Error(
    `Broker health check timed out: ${lastError?.message || "no response"}`,
  );
}

async function waitForBrokerShutdown(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/health`);
    } catch {
      return;
    }
    await delay(50);
  }
  throw new Error("Broker did not exit after the Adapter stopped");
}

async function expectOversizedBridgeRequestRejected(port) {
  const response = await fetch(
    `http://127.0.0.1:${port}/v1/adapters/register`,
    {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({
        hostKey: "codex",
        padding: "x".repeat(1024 * 1024),
      }),
    },
  );
  const body = await response.json();
  assert.equal(response.status, 500);
  assert.match(String(body.error || ""), /body is too large/);
}

async function waitForBrokerHandshake(port, timeoutMs = 5_000) {
  return await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/extension`);
    let hello = null;
    let adapterDevice = null;
    const timer = setTimeout(() => {
      socket.close();
      reject(
        new Error(
          `Broker WebSocket handshake timed out: ${JSON.stringify({hello, adapterDevice})}`,
        ),
      );
    }, timeoutMs);
    socket.addEventListener("message", (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message?.type === "broker.hello") {
          hello = message;
          adapterDevice = message.devices?.find(
            (device) => device.host === expectedHost,
          ) || adapterDevice;
        } else if (
          message?.type === "device.hello" &&
          message.device?.host === expectedHost
        ) {
          adapterDevice = message.device;
        }
        if (!hello || !adapterDevice) return;
        clearTimeout(timer);
        socket.addEventListener(
          "close",
          () => resolve({hello, adapterDevice}),
          {once: true},
        );
        socket.close();
      } catch (error) {
        clearTimeout(timer);
        socket.close();
        reject(error);
      }
    });
    socket.addEventListener("error", (event) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Broker WebSocket failed: ${event.message || "connection error"}`,
        ),
      );
    });
  });
}

async function stopChild(child) {
  if (child.exitCode !== null) return;
  const exited = once(child, "exit");
  // On Windows the launcher is cmd.exe with the engine as its child, so stop the whole tree.
  if (process.platform === "win32" && child.pid) {
    const treeKill = spawn("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {stdio: "ignore"});
    await once(treeKill, "exit").catch(() => null);
  } else {
    child.kill("SIGTERM");
  }
  await Promise.race([exited, delay(2_000)]);
}

const port = 20_000 + Math.floor(Math.random() * 20_000);
const child = spawn(
  process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : launcher,
  process.platform === "win32" ? ["/d", "/s", "/c", launcher] : [],
  {
    cwd: stateDirectory,
    env: {
      ...process.env,
      CLAUDECODE: "1",
      ...server.env,
      MEDIACLAW_AGENT_ENGINE_HOME: engineHome,
      // Short enough to prove the Broker exits on its own, long enough for slow runners (macOS on
      // Intel) to finish the checks below before it does.
      MEDIACLAW_AGENT_BROKER_IDLE_MS: "3000",
      MEDIACLAW_AGENT_ADAPTER_SWEEP_MS: "200",
      MEDIACLAW_AGENT_ADAPTER_TTL_MS: "3000",
      MEDIACLAW_AGENT_DISABLE_UPDATE_CHECK: "1",
      MEDIACLAW_AGENT_PORT: String(port),
      MEDIACLAW_AGENT_STATE_DIR: stateDirectory,
    },
    stdio: ["pipe", "pipe", "pipe"],
  },
);

let stdout = "";
let stderr = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => { stdout += chunk; });
child.stderr.on("data", (chunk) => { stderr += chunk; });

try {
  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {protocolVersion: "2025-11-25"},
  })}\n`);

  // The first start may still be downloading the engine.
  const deadline = Date.now() + 10 * 60_000;
  let response = null;
  while (Date.now() < deadline && !response) {
    response = stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .find((message) => message?.id === 1) || null;
    if (!response) await new Promise((resolve) => setTimeout(resolve, 50));
  }

  assert.ok(response, `runtime did not initialize: ${stderr}`);
  // macOS 27 kills executables whose signature does not match their contents.
  if (process.platform === "darwin") {
    const engineBinary = path.join(engineHome, `bun-v${engine.version}-${platformKey}`, "bun");
    const verify = spawnSync("codesign", ["--verify", "--strict", engineBinary], {encoding: "utf8"});
    assert.equal(verify.status, 0, `macOS engine signature is invalid: ${verify.stderr.trim()}`);
  }
  assert.equal(response.result?.serverInfo?.version, packageJson.version);
  assert.match(response.result?.serverInfo?.icons?.[0]?.src || "", /^data:image\/png;base64,/);
  const health = await waitForBrokerHealth(port);
  assert.equal(health.websocketPath, "/extension");
  await expectOversizedBridgeRequestRejected(port);
  const {hello, adapterDevice} = await waitForBrokerHandshake(port);
  assert.equal(hello.serverVersion, response.result.serverInfo.version);
  assert.equal(hello.protocolVersion, "3");
  assert.equal(adapterDevice.host, expectedHost);
  console.log(`Runtime MCP and WebSocket smoke test passed on ${platformKey}.`);
} finally {
  await stopChild(child);
  await waitForBrokerShutdown(port);
  // On Windows the Broker's engine executable stays locked for a moment after it stops answering.
  for (let attempt = 1; attempt <= 40; attempt += 1) {
    try {
      await rm(stateDirectory, {recursive: true, force: true});
      break;
    } catch (error) {
      if (process.platform !== "win32" || attempt === 40) {
        if (process.platform === "win32" && error.code === "EPERM") break;
        throw error;
      }
      await delay(250);
    }
  }
}
