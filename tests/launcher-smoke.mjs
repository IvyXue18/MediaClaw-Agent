import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {access, mkdtemp, readdir, readFile, rm} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// Starts the platform launcher from an empty engine folder, the way a host does on first use: it
// downloads and verifies the pinned Bun engine from the real sources, then the MCP server starts
// on it. A second start points every source at a closed port to prove an installed engine needs
// no network, which is what every later Agent upgrade relies on.
//
//   node tests/launcher-smoke.mjs [--sources "github mirror" | mirror | github]
//
// `--sources mirror` checks that the domestic mirror alone serves a complete, matching engine.
const sourcesIndex = process.argv.indexOf("--sources");
const sources = sourcesIndex > 0 ? process.argv[sourcesIndex + 1] : "github mirror";
assert.ok(sources, "--sources needs a value");

const pluginRoot = path.resolve("plugins/mediaclaw");
const packageJson = JSON.parse(await readFile("package.json", "utf8"));
const engine = JSON.parse(await readFile(path.join(pluginRoot, "contracts/bun-engine.json"), "utf8"));
const isMusl = process.platform === "linux" && (
  await readFile("/etc/alpine-release", "utf8").then(() => true).catch(() => false)
);
const platformKey = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}${isMusl ? "-musl" : ""}`;
assert.ok(engine.platforms[platformKey], `unsupported launcher smoke target: ${platformKey}`);

const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "mediaclaw-launcher-"));
// The runtime smoke can reuse the engine this test installs by passing the same folder. A forced
// single source always starts from an empty folder, or it would only prove an earlier download.
const engineHome = sourcesIndex > 0
  ? path.join(temporaryRoot, "engine")
  : process.env.MEDIACLAW_AGENT_ENGINE_HOME || path.join(temporaryRoot, "engine");
const installedEngine = path.join(
  engineHome,
  `bun-v${engine.version}-${platformKey}`,
  process.platform === "win32" ? "bun.exe" : "bun",
);
const launcher = path.join(pluginRoot, "scripts", "launch-agent.cmd");
const closedPort = await new Promise((resolve) => {
  const probe = http.createServer().listen(0, "127.0.0.1", () => {
    const {port} = probe.address();
    probe.close(() => resolve(port));
  });
});

function startLauncher(args, env) {
  const command = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : launcher;
  const commandArgs = process.platform === "win32" ? ["/d", "/s", "/c", launcher, ...args] : args;
  const child = spawn(command, commandArgs, {
    cwd: temporaryRoot,
    env: {...process.env, MEDIACLAW_AGENT_ENGINE_HOME: engineHome, ...env},
    stdio: ["pipe", "pipe", "pipe"],
  });
  const output = {stdout: "", stderr: ""};
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { output.stdout += chunk; });
  child.stderr.on("data", (chunk) => { output.stderr += chunk; });
  return {child, output};
}

async function stop(child) {
  child.stdin.end();
  if (process.platform === "win32" && child.pid) {
    const treeKill = spawn("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {stdio: "ignore"});
    await once(treeKill, "exit").catch(() => null);
  }
  if (child.exitCode === null) {
    await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 2_000))]);
  }
  if (child.exitCode === null) child.kill("SIGTERM");
}

let server = null;
try {
  const started = Date.now();
  const prepare = startLauncher(["--prepare"], {MEDIACLAW_AGENT_ENGINE_SOURCES: sources});
  const [prepareCode] = await once(prepare.child, "exit");
  const prepareSeconds = Math.round((Date.now() - started) / 1000);
  assert.equal(prepareCode, 0, `engine preparation failed: ${prepare.output.stderr}`);
  await access(installedEngine).catch(async () => {
    const listing = await readdir(engineHome, {recursive: true}).catch((error) => [String(error)]);
    assert.fail(`engine missing at ${installedEngine}\nengine folder: ${JSON.stringify(listing)}\nlauncher: ${prepare.output.stderr}`);
  });
  if (sources !== "github mirror") {
    // A single forced source must finish on its own; a partial or mismatched file is a broken source.
    assert.doesNotMatch(prepare.output.stderr, /未完成|incomplete|SHA-256/, `source ${sources} failed: ${prepare.output.stderr}`);
  }

  const dead = `http://127.0.0.1:${closedPort}`;
  server = startLauncher([], {
    MEDIACLAW_AGENT_ENGINE_GITHUB_URL: dead,
    MEDIACLAW_AGENT_ENGINE_MIRROR_URL: dead,
    PLUGIN_DATA: path.join(temporaryRoot, "plugin-data"),
    MEDIACLAW_AGENT_BROKER_IDLE_MS: "300",
    MEDIACLAW_AGENT_ADAPTER_SWEEP_MS: "100",
    MEDIACLAW_AGENT_ADAPTER_TTL_MS: "300",
    MEDIACLAW_AGENT_DISABLE_UPDATE_CHECK: "1",
    MEDIACLAW_AGENT_HOST: "codex",
    MEDIACLAW_AGENT_PORT: String(20_000 + Math.floor(Math.random() * 20_000)),
    MEDIACLAW_AGENT_STATE_DIR: path.join(temporaryRoot, "state"),
  });
  server.child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {protocolVersion: "2025-11-25"},
  })}\n`);
  const deadline = Date.now() + 15_000;
  let response = null;
  while (Date.now() < deadline && !response) {
    response = server.output.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .find((message) => message?.id === 1) || null;
    if (!response) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(response, `platform launcher did not initialize: ${server.output.stderr}`);
  assert.equal(response.result?.serverInfo?.version, packageJson.version);
  assert.doesNotMatch(server.output.stderr, /正在准备运行引擎/, "an installed engine must not be downloaded again");
  console.log(`Platform launcher smoke passed for ${platformKey} (sources: ${sources}, engine ready in ${prepareSeconds}s).`);
} finally {
  if (server) await stop(server.child);
  let cleanupError = null;
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    try {
      await rm(temporaryRoot, {recursive: true, force: true});
      cleanupError = null;
      break;
    } catch (error) {
      cleanupError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  if (cleanupError && !(process.platform === "win32" && cleanupError.code === "EPERM")) {
    throw cleanupError;
  }
}
