// Exercises the platform launcher's engine download against a local server that injects faults:
// an unreachable first source, a connection cut mid-way, corrupted bytes, a server that ignores
// byte ranges, two launchers starting together and a launcher killed mid-download.
//
//   node tests/engine-download-smoke.mjs [archive-dir]
//
// The launcher pins the official archive by SHA-256, so the real archive for this platform is
// served. [archive-dir] may already hold it; otherwise it is downloaded once from the pinned URL.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {once} from "node:events";
import {createReadStream, existsSync} from "node:fs";
import {mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const manifest = JSON.parse(await readFile("plugins/mediaclaw/contracts/bun-engine.json", "utf8"));
const isMusl = process.platform === "linux" && (
  existsSync("/etc/alpine-release") ||
  /musl/i.test(await new Promise((resolve) => {
    const child = spawn("ldd", ["--version"], {stdio: ["ignore", "pipe", "pipe"]});
    let text = "";
    child.stdout.on("data", (chunk) => { text += chunk; });
    child.stderr.on("data", (chunk) => { text += chunk; });
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(text));
  }))
);
const platformKey = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}${isMusl ? "-musl" : ""}`;
const platform = manifest.platforms[platformKey];
assert.ok(platform, `no pinned engine for ${platformKey}`);
const engineId = `bun-v${manifest.version}-${platformKey}`;
const bunName = process.platform === "win32" ? "bun.exe" : "bun";

const workRoot = await mkdtemp(path.join(os.tmpdir(), "mediaclaw-engine-download-"));
const archiveDir = path.resolve(process.argv[2] || path.join(workRoot, "archives"));
const archivePath = path.join(archiveDir, platform.archive);

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

if (!existsSync(archivePath) || (await sha256(archivePath)) !== platform.sha256) {
  await mkdir(archiveDir, {recursive: true});
  const response = await fetch(`${manifest.githubBaseUrl}/${platform.archive}`);
  assert.ok(response.ok, `could not fetch ${platform.archive}: ${response.status}`);
  await writeFile(archivePath, Buffer.from(await response.arrayBuffer()));
  assert.equal(await sha256(archivePath), platform.sha256, "downloaded archive does not match the pin");
}
const archive = await readFile(archivePath);

// Each source has a behaviour the scenario sets: ok, abort (cut after N bytes once), corrupt,
// ignoreRange (always answer 200 with the whole file), slow (throttled, for the kill scenario) or
// hang (accept the request and never answer, like a GitHub route that stalls) or errorPage (a
// proxy answering 200 with an HTML page).
const behaviour = {github: {mode: "ok"}, mirror: {mode: "ok"}};
let requests = [];
const server = http.createServer((request, response) => {
  const [, source, file] = request.url.split("/");
  const rule = behaviour[source];
  const range = /^bytes=(\d+)-$/.exec(request.headers.range || "");
  requests.push({source, range: range ? Number(range[1]) : 0});
  if (rule?.mode === "hang") return;
  if (rule?.mode === "errorPage") {
    response.writeHead(200, {"content-type": "text/html"}).end("<html>proxy error</html>");
    return;
  }
  if (!rule || file !== platform.archive) {
    response.writeHead(404).end();
    return;
  }
  let start = range && rule.mode !== "ignoreRange" ? Number(range[1]) : 0;
  if (start >= archive.length) {
    response.writeHead(416).end();
    return;
  }
  let body = archive.subarray(start);
  if (rule.mode === "corrupt") {
    body = Buffer.from(body);
    body[body.length - 1] ^= 0xff;
  }
  response.writeHead(start ? 206 : 200, {
    "content-length": body.length,
    "accept-ranges": rule.mode === "ignoreRange" ? "none" : "bytes",
    ...(start ? {"content-range": `bytes ${start}-${archive.length - 1}/${archive.length}`} : {}),
  });
  if (rule.mode === "abort" && !rule.done) {
    rule.done = true;
    response.write(body.subarray(0, rule.bytes), () => response.socket.destroy());
    return;
  }
  if (rule.mode === "slow") {
    let offset = 0;
    const timer = setInterval(() => {
      if (response.destroyed) return clearInterval(timer);
      const chunk = body.subarray(offset, offset + 256 * 1024);
      offset += chunk.length;
      if (!chunk.length) {
        clearInterval(timer);
        response.end();
        return;
      }
      response.write(chunk);
    }, 100);
    response.on("close", () => clearInterval(timer));
    return;
  }
  response.end(body);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const closedPort = await new Promise((resolve) => {
  const probe = http.createServer().listen(0, "127.0.0.1", () => {
    const {port} = probe.address();
    probe.close(() => resolve(port));
  });
});

const launcher = path.resolve("plugins/mediaclaw/scripts/launch-agent.cmd");
// engineHome null leaves the cache to the launcher's own choice, sources null its default order;
// env adds host variables and cwd stands in for the host's working directory.
function runLauncher(engineHome, {sources = "github mirror", github = `${origin}/github`, mirror = `${origin}/mirror`, env = {}, cwd, detached = false} = {}) {
  const command = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : launcher;
  const args = process.platform === "win32" ? ["/d", "/s", "/c", launcher, "--prepare"] : ["--prepare"];
  const inherited = {...process.env};
  for (const name of ["MEDIACLAW_AGENT_ENGINE_HOME", "XDG_CACHE_HOME", "PLUGIN_DATA", "CODEBUDDY_PLUGIN_DATA", "CLAUDE_PLUGIN_DATA"]) {
    delete inherited[name];
  }
  const child = spawn(command, args, {
    env: {
      ...inherited,
      ...(engineHome ? {MEDIACLAW_AGENT_ENGINE_HOME: engineHome} : {}),
      ...(sources ? {MEDIACLAW_AGENT_ENGINE_SOURCES: sources} : {}),
      MEDIACLAW_AGENT_ENGINE_GITHUB_URL: github,
      MEDIACLAW_AGENT_ENGINE_MIRROR_URL: mirror,
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
    ...(cwd ? {cwd} : {}),
    detached,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = once(child, "exit").then(([code]) => ({code, stderr}));
  return {child, done};
}

async function prepare(engineHome, options) {
  const started = Date.now();
  const result = await runLauncher(engineHome, options).done;
  return {...result, seconds: (Date.now() - started) / 1000};
}

async function commandPath(name) {
  return await new Promise((resolve) => {
    const child = spawn("sh", ["-c", `command -v ${name}`], {stdio: ["ignore", "pipe", "ignore"]});
    let text = "";
    child.stdout.on("data", (chunk) => { text += chunk; });
    child.on("error", () => resolve(""));
    child.on("close", (code) => resolve(code === 0 ? text.trim() : ""));
  });
}

const enginePath = (home) => path.join(home, engineId, bunName);
const partPath = (home) => path.join(home, `${path.basename(platform.archive, ".zip")}-v${manifest.version}.zip.part`);
const reset = () => {
  requests = [];
  behaviour.github = {mode: "ok"};
  behaviour.mirror = {mode: "ok"};
};
let failures = 0;
async function scenario(name, body) {
  reset();
  const home = path.join(workRoot, name.replace(/\W+/g, "-"));
  try {
    await body(home);
    console.log(`ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}\n${error.stack || error}`);
  }
}

try {
  await scenario("unreachable GitHub falls back to the mirror quickly", async (home) => {
    const result = await prepare(home, {github: `http://127.0.0.1:${closedPort}/github`});
    assert.equal(result.code, 0, result.stderr);
    assert.ok(existsSync(enginePath(home)));
    assert.ok(result.seconds < 30, `fallback took ${result.seconds}s`);
    assert.equal(existsSync(partPath(home)), false, "the verified archive is removed after install");
  });

  await scenario("a connection cut mid-way resumes instead of restarting", async (home) => {
    behaviour.mirror = {mode: "abort", bytes: Math.floor(archive.length / 3)};
    const result = await prepare(home, {sources: "mirror"});
    assert.equal(result.code, 0, result.stderr);
    const ranges = requests.filter((request) => request.source === "mirror").map((request) => request.range);
    assert.equal(ranges[0], 0);
    assert.ok(ranges[1] > 0, `second request should resume: ${JSON.stringify(ranges)}`);
  });

  await scenario("a later start resumes the partial file a killed start left", async (home) => {
    behaviour.mirror = {mode: "slow"};
    // Its own process group, so the kill below can take the download with it.
    const first = runLauncher(home, {sources: "mirror", detached: process.platform !== "win32"});
    // Slow runners (Windows on ARM) need a while before the first bytes arrive.
    const deadline = Date.now() + 90_000;
    let size = 0;
    while (Date.now() < deadline) {
      size = await stat(partPath(home)).then((info) => info.size).catch(() => 0);
      if (size > 1024 * 1024) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(size > 1024 * 1024, "the download never started before the kill");
    // Kill the launcher and its download outright: no trap runs, the lock stays behind, and nothing
    // finishes the file, so the next start has to continue it itself.
    if (process.platform === "win32") {
      await once(spawn("taskkill.exe", ["/pid", String(first.child.pid), "/t", "/f"], {stdio: "ignore"}), "exit");
    } else {
      process.kill(-first.child.pid, "SIGKILL");
    }
    await first.done;
    const kept = (await stat(partPath(home))).size;
    assert.ok(kept > 0, "partial file kept after the kill");
    behaviour.mirror = {mode: "ok"};
    requests = [];
    const result = await prepare(home, {sources: "mirror"});
    assert.equal(result.code, 0, result.stderr);
    assert.ok(existsSync(enginePath(home)));
    assert.ok(requests.length > 0, "the next start sent no request");
    assert.ok(requests.every((request) => request.range >= kept), `restarted from zero: ${JSON.stringify(requests)}, kept ${kept}`);
  });

  await scenario("a later start resumes after the whole download was stopped", async (home) => {
    await mkdir(home, {recursive: true});
    const kept = Math.floor(archive.length / 2);
    await writeFile(partPath(home), archive.subarray(0, kept));
    const result = await prepare(home, {sources: "mirror"});
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(requests.map((request) => request.range), [kept]);
  });

  await scenario("corrupted bytes are discarded and never installed", async (home) => {
    behaviour.github = {mode: "corrupt"};
    const result = await prepare(home, {sources: "github"});
    assert.notEqual(result.code, 0);
    assert.equal(existsSync(enginePath(home)), false);
    assert.equal(existsSync(partPath(home)), false, "a file failing SHA-256 is deleted");
  });

  await scenario("a server that ignores byte ranges restarts the file cleanly", async (home) => {
    await mkdir(home, {recursive: true});
    await writeFile(partPath(home), archive.subarray(0, 1024 * 1024));
    behaviour.mirror = {mode: "ignoreRange"};
    const result = await prepare(home, {sources: "mirror"});
    assert.equal(result.code, 0, result.stderr);
    assert.ok(existsSync(enginePath(home)));
  });

  await scenario("a source that ignores ranges leaves the partial file for one that resumes", async (home) => {
    await mkdir(home, {recursive: true});
    const kept = Math.floor(archive.length / 2);
    await writeFile(partPath(home), archive.subarray(0, kept));
    behaviour.github = {mode: "ignoreRange"};
    const result = await prepare(home);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(existsSync(enginePath(home)));
    // curl, Python and .NET leave the kept bytes for the mirror. BusyBox wget, the only downloader
    // on Alpine, takes the whole file the source sent instead, which also ends in a verified engine.
    if (await commandPath("curl") || process.platform === "win32") {
      const mirror = requests.filter((request) => request.source === "mirror").map((request) => request.range);
      assert.deepEqual(mirror, [kept], `the mirror should continue the kept bytes: ${JSON.stringify(requests)}`);
    }
  });

  await scenario("an error page served with status 200 is never continued as the archive", async (home) => {
    behaviour.github = {mode: "errorPage"};
    const result = await prepare(home);
    assert.equal(result.code, 0, result.stderr);
    const mirror = requests.filter((request) => request.source === "mirror").map((request) => request.range);
    assert.deepEqual(mirror, [0], `the mirror must start a fresh archive: ${JSON.stringify(requests)}`);
  });

  await scenario("hosts with their own plugin data share one per-user engine cache", async (home) => {
    // Each host passes its own data folder; the engine still lands once in the per-user cache.
    const user = process.platform === "win32" ? {LOCALAPPDATA: path.join(home, "local")} : {HOME: path.join(home, "user")};
    const first = await prepare(null, {env: {...user, CLAUDE_PLUGIN_DATA: path.join(home, "claude")}});
    assert.equal(first.code, 0, first.stderr);
    const shared = process.platform === "win32"
      ? path.join(home, "local", "MediaClaw", "Agent", "engine")
      : path.join(home, "user", ".cache", "mediaclaw-agent", "engine");
    assert.ok(existsSync(enginePath(shared)), "engine is in the per-user cache");
    requests = [];
    const second = await prepare(null, {env: {...user, CODEBUDDY_PLUGIN_DATA: path.join(home, "workbuddy"), PLUGIN_DATA: path.join(home, "codex")}});
    assert.equal(second.code, 0, second.stderr);
    assert.equal(requests.length, 0, "a second host reuses the engine without downloading");
  });

  await scenario("two hosts starting together download once", async (home) => {
    behaviour.github = {mode: "slow"};
    const [a, b] = await Promise.all([
      runLauncher(home, {sources: "github"}).done,
      runLauncher(home, {sources: "github"}).done,
    ]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    assert.equal(requests.filter((request) => request.range === 0).length, 1, JSON.stringify(requests));
  });

  await scenario("a start killed while GitHub hangs makes the next start try the mirror first", async (home) => {
    behaviour.github = {mode: "hang"};
    const first = runLauncher(home, {sources: null});
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    // A host that gives up within seconds, before the 5 s connect limit could move on.
    if (process.platform === "win32") {
      await once(spawn("taskkill.exe", ["/pid", String(first.child.pid), "/t", "/f"], {stdio: "ignore"}), "exit");
    } else {
      first.child.kill("SIGKILL");
    }
    await first.done;
    requests = [];
    const result = await prepare(home, {sources: null});
    assert.equal(result.code, 0, result.stderr);
    assert.equal(requests[0]?.source, "mirror", JSON.stringify(requests));
  });

  await scenario("a damaged installed engine is downloaded again", async (home) => {
    assert.equal((await prepare(home)).code, 0);
    // Replace the file rather than writing into it: Linux refuses to open a binary for writing while
    // a process that just ran it is still going away (ETXTBSY).
    await rm(enginePath(home), {force: true});
    await writeFile(enginePath(home), "damaged", {mode: 0o755});
    requests = [];
    const result = await prepare(home);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(requests.length > 0, "the damaged engine was not replaced");
    assert.ok((await stat(enginePath(home))).size > 10_000_000);
  });

  if (process.platform !== "win32" && await commandPath("python3")) {
    await scenario("Python never imports modules from the user's project", async (home) => {
      // Leave Python as the only downloader and unzipper, in a project that shadows its modules.
      const bin = path.join(home, "bin");
      const project = path.join(home, "project");
      const marker = path.join(home, "PROJECT_CODE_RAN");
      await mkdir(bin, {recursive: true});
      await mkdir(path.join(project, "urllib"), {recursive: true});
      const shadow = `open(${JSON.stringify(marker)}, "w").write("x")\n`;
      await writeFile(path.join(project, "zipfile.py"), shadow);
      await writeFile(path.join(project, "urllib", "__init__.py"), shadow);
      for (const tool of ["sh", "dash", "mkdir", "rm", "cat", "find", "sleep", "wc", "tr", "awk", "head", "sed", "cut", "shasum", "sha256sum", "perl", "mv", "chmod", "uname", "dirname", "grep", "python3", "ps", "ldd", "env"]) {
        const found = await commandPath(tool);
        if (found) await symlink(found, path.join(bin, tool)).catch(() => null);
      }
      const result = await prepare(path.join(home, "engine"), {sources: "mirror", cwd: project, env: {PATH: bin}});
      assert.equal(result.code, 0, result.stderr);
      assert.equal(existsSync(marker), false, "a module from the working directory was imported");
    });
  }

  await scenario("an installed engine starts with no network at all", async (home) => {
    assert.equal((await prepare(home)).code, 0);
    requests = [];
    const dead = `http://127.0.0.1:${closedPort}`;
    const result = await prepare(home, {github: dead, mirror: dead});
    assert.equal(result.code, 0, result.stderr);
    assert.equal(requests.length, 0);
    assert.ok(result.seconds < 5, `cached start took ${result.seconds}s`);
  });
} finally {
  server.closeAllConnections?.();
  server.close();
  await rm(workRoot, {recursive: true, force: true}).catch(() => null);
}

if (failures) {
  console.log(`${failures} engine download scenario(s) failed on ${platformKey}.`);
  process.exitCode = 1;
} else {
  console.log(`Engine download scenarios passed on ${platformKey}.`);
}
