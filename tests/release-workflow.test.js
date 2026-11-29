import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";

const release = await readFile(".github/workflows/release.yml", "utf8");
const download = await readFile(".github/workflows/launcher-download.yml", "utf8");
const runners = ["macos-15", "macos-15-intel", "ubuntu-24.04", "ubuntu-24.04-arm", "windows-2025", "windows-11-arm"];

test("a release builds no runtime: the package runs on the pinned official Bun engine", () => {
  assert.doesNotMatch(release, /bun build --compile|codesign --force|attest-build-provenance/);
  assert.doesNotMatch(release, /mediaclaw-agent-\*|checksums\.txt|runtime-manifest/);
  const publish = release.slice(release.indexOf("name: Publish GitHub release"));
  assert.doesNotMatch(publish, /files:/, "the GitHub release carries notes only");
});

test("every platform starts the tagged package through its launcher before the release is published", () => {
  for (const runner of runners) assert.match(release, new RegExp(`- ${runner}$`, "m"), runner);
  assert.match(release, /node tests\/launcher-smoke\.mjs/);
  assert.match(release, /node tests\/runtime-smoke\.mjs/);
  assert.match(release, /node:22-alpine/);
  assert.match(release, /needs: \[launcher-smoke, launcher-smoke-alpine\]/);
  // Users without GitHub rely on the mirror alone.
  assert.equal(release.match(/launcher-smoke\.mjs --sources mirror/g)?.length, 2);
  // The runner context is not available in a job-level env and would reject the whole workflow.
  for (const block of release.split(/\n  [a-z-]+:\n/).slice(1)) {
    const jobEnv = /^    env:\n((?:      .*\n)+)/m.exec(block)?.[1] || "";
    assert.doesNotMatch(jobEnv, /runner\./);
  }
});

test("the download workflow checks each real source alone and the fault scenarios on every platform", () => {
  for (const runner of runners) assert.match(download, new RegExp(`- ${runner}$`, "m"), runner);
  assert.match(download, /launcher-smoke\.mjs --sources mirror/);
  assert.match(download, /launcher-smoke\.mjs --sources github/);
  assert.match(download, /engine-download-smoke\.mjs/);
  assert.match(download, /node:22-alpine/);
  assert.match(download, /shell: cmd/);
});
