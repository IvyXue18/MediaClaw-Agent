import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const scripts = path.resolve("plugins/mediaclaw/scripts");
const engine = JSON.parse(fs.readFileSync("plugins/mediaclaw/contracts/bun-engine.json", "utf8"));
const posix = fs.readFileSync(path.join(scripts, "launch-agent"), "utf8");
const windows = fs.readFileSync(path.join(scripts, "launch-agent.cmd"), "utf8").replaceAll("\r\n", "\n");

test("the engine manifest pins one official Bun archive per supported platform", () => {
  assert.equal(engine.engine, "bun");
  assert.match(engine.version, /^\d+\.\d+\.\d+$/);
  assert.equal(engine.githubBaseUrl, `https://github.com/oven-sh/bun/releases/download/bun-v${engine.version}`);
  assert.equal(engine.mirrorBaseUrl, `https://media.mediaclaw.app/agent/engine/bun-v${engine.version}`);
  assert.deepEqual(Object.keys(engine.platforms).sort(), [
    "darwin-arm64", "darwin-x64", "linux-arm64", "linux-arm64-musl",
    "linux-x64", "linux-x64-musl", "windows-arm64", "windows-x64",
  ]);
  for (const [platform, pin] of Object.entries(engine.platforms)) {
    assert.match(pin.archive, /^bun-[a-z0-9-]+\.zip$/, platform);
    assert.equal(pin.entry, `${pin.archive.slice(0, -4)}/${platform.startsWith("windows") ? "bun.exe" : "bun"}`, platform);
    assert.ok(Number.isSafeInteger(pin.size) && pin.size > 10_000_000, platform);
    assert.match(pin.sha256, /^[0-9a-f]{64}$/, platform);
  }
});

test("the macOS/Linux launcher embeds exactly the pinned archives", () => {
  assert.match(posix, new RegExp(`^BUN_VERSION="${engine.version}"$`, "m"));
  for (const [platform, pin] of Object.entries(engine.platforms)) {
    if (platform.startsWith("windows")) continue;
    const line = `PLATFORM="${platform}"; ARCHIVE="${pin.archive.slice(0, -4)}"; SIZE=${pin.size}; SHA256="${pin.sha256}"`;
    assert.ok(posix.includes(line), `launch-agent is missing ${line}`);
  }
  assert.equal(posix.match(/SHA256="[0-9a-f]{64}"/g).length, 6);
});

test("the Windows launcher embeds exactly the pinned archives", () => {
  assert.match(windows, new RegExp(`^set "MC_BUN_VERSION=${engine.version}"$`, "m"));
  for (const platform of ["windows-x64", "windows-arm64"]) {
    const pin = engine.platforms[platform];
    const block = [
      `set "MC_ENGINE_PLATFORM=${platform}"`,
      `set "MC_ENGINE_ARCHIVE=${pin.archive.slice(0, -4)}"`,
      `set "MC_ENGINE_SIZE=${pin.size}"`,
      `set "MC_ENGINE_SHA256=${pin.sha256}"`,
    ].join("\n");
    assert.ok(windows.includes(block), `launch-agent.cmd is missing the ${platform} pin`);
  }
});

test("launchers try GitHub fast first, then the mirror patiently, and resume one partial file", () => {
  assert.match(posix, /ENGINE_SOURCES="\$\{MEDIACLAW_AGENT_ENGINE_SOURCES:-github mirror\}"/);
  assert.match(posix, /fetch "\$GITHUB_BASE_URL\/\$ARCHIVE\.zip" 60 5 204800 8/);
  assert.match(posix, /fetch "\$MIRROR_BASE_URL\/\$ARCHIVE\.zip" "" 15 51200 30/);
  assert.match(posix, /--continue-at/);
  assert.match(windows, /set "MC_ENGINE_SOURCES=github mirror"/);
  assert.match(windows, /'--connect-timeout', '5', '--speed-limit', '204800', '--speed-time', '8', '--max-time', '60'/);
  assert.match(windows, /'--connect-timeout', '15', '--speed-limit', '51200', '--speed-time', '30'/);
  assert.match(windows, /'--continue-at', '-'/);
});

test("the engine cache is shared per user, keyed by Bun version, with host data as a fallback", () => {
  assert.match(posix, /consider_home "\$XDG_CACHE_HOME\/mediaclaw-agent\/engine"/);
  assert.match(posix, /consider_home "\$HOME\/\.cache\/mediaclaw-agent\/engine"/);
  assert.match(posix, /consider_home "\$\{CLAUDE_PLUGIN_DATA:\+\$CLAUDE_PLUGIN_DATA\/engine\}"/);
  assert.match(posix, /ENGINE_ID="bun-v\$BUN_VERSION-\$PLATFORM"/);
  assert.match(windows, /call :consider_home "%LOCALAPPDATA%\\MediaClaw\\Agent\\engine"/);
  assert.match(windows, /set "MC_ENGINE_ID=bun-v%MC_BUN_VERSION%-%MC_ENGINE_PLATFORM%"/);
  // Agent upgrades must not change where the engine lives.
  for (const source of [posix, windows]) assert.doesNotMatch(source, /RELEASE_VERSION|runtime[\\/]v/);
});

test("launchers run this package's code on the engine without reading the user's project config", () => {
  const guards = /--no-env-file --no-install "?--config=/;
  assert.match(posix, guards);
  assert.match(posix, /"\$SCRIPT_DIR\/runtime-entry\.mjs" "\$@"/);
  assert.match(windows, guards);
  assert.match(windows, /"%~dp0runtime-entry\.mjs" %\*/);
  assert.equal(fs.readFileSync(path.join(scripts, "bunfig.toml"), "utf8").replace(/^#.*$/gm, "").trim(), "");
  // Launchers up to 0.4.2 set this for their compiled runtime; the engine must never inherit it.
  assert.match(posix, /unset MEDIACLAW_AGENT_STANDALONE/);
  assert.match(windows, /set "MEDIACLAW_AGENT_STANDALONE="/);
});

test("the Windows download runs from a PowerShell script cmd.exe never parses", () => {
  const marker = "::MC-ENGINE-POWERSHELL";
  const at = windows.lastIndexOf(marker);
  assert.ok(at > 0, "the PowerShell script follows its marker at the end of the launcher");
  const batch = windows.slice(0, at);
  const script = windows.slice(at + marker.length);
  const invocation = batch.split("\n").find((line) => line.startsWith("powershell.exe"));
  assert.ok(invocation && invocation.length < 400, "cmd.exe only passes a short loader");
  assert.match(invocation, /ReadAllText\(\$env:MC_LAUNCHER\)/);
  assert.match(invocation, /LastIndexOf\(\$mark\)/);
  assert.match(batch, /set "MC_LAUNCHER=%~f0"/);
  // Every path out of the batch part ends before the script, so cmd.exe never runs PowerShell lines.
  assert.match(batch, /exit \/b %ERRORLEVEL%\n\n/);
  for (const [open, close] of ["{}", "()", "[]"]) {
    assert.equal(script.split(open).length, script.split(close).length, `balanced ${open}${close}`);
  }
  assert.doesNotMatch(script, /Invoke-WebRequest/, "the fallback must resume and time out like curl");
  assert.match(script, /AddRange\(\[int64\]\$offset\)/);
  assert.match(script, /catch \[System\.IO\.IOException\]/, "only a busy lock file means another download");
});

test("launchers never let Python import modules from the user's working directory", () => {
  // Every place that runs Python (not the availability checks or messages that name it).
  const calls = posix.match(/python3 (?!>\/dev\/null|或)[^\n]*/g) || [];
  assert.equal(calls.length, 3);
  for (const call of calls) assert.match(call, /^python3 -I /, call);
});

test("the Python fallbacks embedded in the launcher compile", (t) => {
  try {
    execFileSync("python3", ["--version"], {stdio: "ignore"});
  } catch {
    t.skip("python3 is not installed");
    return;
  }
  const fetchSource = /^PY_FETCH='\n([\s\S]*?)\n'$/m.exec(posix)?.[1];
  const inline = [...posix.matchAll(/python3 -I -c '\n([\s\S]*?)\n' /g)].map((match) => match[1]);
  assert.ok(fetchSource, "PY_FETCH");
  assert.equal(inline.length, 2, "sha256 and unzip fallbacks");
  for (const source of [fetchSource, ...inline]) {
    execFileSync("python3", ["-I", "-c", "import sys; compile(sys.stdin.read(), 'launcher', 'exec')"], {input: source});
  }
});

test("no shell variable runs straight into non-ASCII text", () => {
  // In the C locale (CI, and GUI apps started without LANG) macOS's bash 3.2 reads the first byte
  // of a following Chinese character as part of the name, and set -u then aborts the launcher.
  const unbraced = posix.split("\n").filter((line) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line));
  assert.deepEqual(unbraced, []);
});

test("an error that ends the launcher mid-download is reported as a failure", () => {
  assert.match(posix, /trap 'cleanup; exit 1' EXIT/);
});

test("the macOS/Linux launcher is valid POSIX sh", () => {
  execFileSync("sh", ["-n", path.join(scripts, "launch-agent")]);
});
