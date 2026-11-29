import crypto from "node:crypto";
import {spawn} from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import {resolveStateDirectory} from "./device-identity.mjs";
import {
  agentHostDisplayName,
  agentHostSupportsAutomaticUpdate,
  agentHostUpdateSource,
  normalizeAgentHostKey,
  isSupportedAgentHost,
} from "./agent-hosts.mjs";

const DEFAULT_RELEASES_URL =
  "https://api.github.com/repos/IvyXue18/MediaClaw-Agent/releases?per_page=5";
const MARKETPLACE_NAME = "mediaclaw-agent";
const PLUGIN_SELECTOR = "mediaclaw@mediaclaw-agent";
const OFFICIAL_REPOSITORY_URL = "https://github.com/IvyXue18/MediaClaw-Agent.git";
const PACKAGE_MANIFEST_PATH = "plugins/mediaclaw/.codex-plugin/plugin.json";
const UPDATE_CHECK_TIMEOUT_MS = 3_000;
const UPDATE_COMMAND_TIMEOUT_MS = 2 * 60 * 1000;
const UPDATE_OUTPUT_LIMIT = 64 * 1024;
const UPDATE_STATE_VERSION = 1;
const WORKBUDDY_CLI_FALLBACKS = [
  process.env.CODEBUDDY_CLI_PATH,
  "/Applications/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy",
  process.env.APPDATA && path.join(process.env.APPDATA, "npm", "codebuddy.cmd"),
  process.env.LOCALAPPDATA && path.join(
    process.env.LOCALAPPDATA,
    "Programs",
    "WorkBuddy AI",
    "resources",
    "app.asar.unpacked",
    "cli",
    "bin",
    "codebuddy.cmd",
  ),
  process.env.HOME && path.join(process.env.HOME, ".local", "bin", "codebuddy"),
  "/usr/local/bin/codebuddy",
  "/usr/bin/codebuddy",
].filter(Boolean);
const CODEX_CLI_FALLBACKS = [
  process.env.CODEX_CLI_PATH,
  process.env.APPDATA && path.join(process.env.APPDATA, "npm", "codex.cmd"),
  process.env.LOCALAPPDATA && path.join(
    process.env.LOCALAPPDATA,
    "Programs",
    "Codex",
    "codex.exe",
  ),
  process.env.HOME && path.join(process.env.HOME, ".local", "bin", "codex"),
  "/opt/homebrew/bin/codex",
  "/usr/local/bin/codex",
  "/usr/bin/codex",
].filter(Boolean);

const CLAUDE_CLI_FALLBACKS = [
  process.env.CLAUDE_CLI_PATH,
  process.env.HOME && path.join(process.env.HOME, ".local", "bin", "claude"),
  process.env.HOME && path.join(process.env.HOME, ".claude", "local", "claude"),
  process.env.APPDATA && path.join(process.env.APPDATA, "npm", "claude.cmd"),
  process.env.USERPROFILE && path.join(process.env.USERPROFILE, ".local", "bin", "claude.exe"),
  "/opt/homebrew/bin/claude",
  "/usr/local/bin/claude",
  "/usr/bin/claude",
].filter(Boolean);

export const AGENT_UPDATE_TOOL = {
  name: "mediaclaw_manage_agent_update",
  description:
    "仅在用户已经明确同意或拒绝当前 agentUpdate 后调用。拒绝不会改动安装；同意后由 Adapter 自动安装并验版。插件文件更新必须等宿主重新打开、新版 Adapter 真实启动后才算激活。",
  annotations: {
    title: "管理 MediaClaw Agent 更新",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      decision: {type: "string", enum: ["approve", "reject"]},
      approvalId: {type: "string", minLength: 1},
      originalGoal: {
        type: "string",
        description: "同意升级时必填：用户尚未完成的原始目标。",
      },
    },
    required: ["decision", "approvalId"],
    additionalProperties: false,
  },
};

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(
    String(value || "").trim(),
  );
  if (!match) return null;
  return {
    raw: String(value).trim().replace(/^v/, ""),
    core: match.slice(1, 4).map(Number),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function comparePrerelease(left, right) {
  if (left.length === 0 || right.length === 0) {
    if (left.length === right.length) return 0;
    return left.length === 0 ? 1 : -1;
  }
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] === undefined) return -1;
    if (right[index] === undefined) return 1;
    const leftNumeric = /^\d+$/.test(left[index]);
    const rightNumeric = /^\d+$/.test(right[index]);
    if (leftNumeric && rightNumeric) {
      const difference = Number(left[index]) - Number(right[index]);
      if (difference !== 0) return Math.sign(difference);
      continue;
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    const difference = left[index].localeCompare(right[index]);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

export function compareVersions(leftValue, rightValue) {
  const left = parseVersion(leftValue);
  const right = parseVersion(rightValue);
  if (!left || !right) return null;
  for (let index = 0; index < left.core.length; index += 1) {
    const difference = left.core[index] - right.core[index];
    if (difference !== 0) return Math.sign(difference);
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

// The launcher exports this only when it runs from a git checkout; local source launchers never do.
function resolvePackageRoot(value) {
  const root = String(value || "").trim();
  return root && path.isAbsolute(root) ? root : "";
}

function canUpdateAutomatically(hostKey, packageRoot) {
  if (!agentHostSupportsAutomaticUpdate(hostKey)) return false;
  return agentHostUpdateSource(hostKey) !== "git_checkout" || Boolean(resolvePackageRoot(packageRoot));
}

// Runs the updated checkout's own launcher. Windows commands go through cmd.exe (shell: true),
// which joins the command line itself, so a path with spaces must arrive quoted.
function launcherPrepareCommand(packageRoot, platform = process.platform) {
  const scripts = path.join(packageRoot, "plugins", "mediaclaw", "scripts");
  if (platform === "win32") {
    return {file: `"${path.join(scripts, "launch-agent.cmd")}"`, args: ["--prepare"]};
  }
  return {file: path.join(scripts, "launch-agent"), args: ["--prepare"]};
}

function updateCommandPlan(hostKey, packageRootValue, targetVersion) {
  if (agentHostUpdateSource(hostKey) === "git_checkout") {
    const packageRoot = resolvePackageRoot(packageRootValue);
    const version = parseVersion(targetVersion);
    if (!packageRoot || !version || version.prerelease.length) return null;
    // Fetch the approved stable release, never the potentially unreleased default branch.
    return {
      commands: [
        {
          file: "git",
          args: ["-C", packageRoot, "status", "--porcelain"],
          requireCleanCheckout: true,
        },
        {
          file: "git",
          args: ["-C", packageRoot, "fetch", "--no-tags", OFFICIAL_REPOSITORY_URL, `refs/tags/v${version.raw}`],
        },
        {
          file: "git",
          args: ["-C", packageRoot, "merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD"],
        },
        {
          file: "git",
          args: ["-C", packageRoot, "merge", "--ff-only", "FETCH_HEAD"],
        },
      ],
      verify: {
        file: "git",
        args: ["-C", packageRoot, "show", `HEAD:${PACKAGE_MANIFEST_PATH}`],
      },
      prepare: launcherPrepareCommand(packageRoot),
    };
  }
  if (hostKey === "workbuddy") {
    return {
      commands: [
        {
          file: "codebuddy",
          fallbackFiles: WORKBUDDY_CLI_FALLBACKS,
          args: ["plugin", "marketplace", "update", MARKETPLACE_NAME],
        },
        {
          file: "codebuddy",
          fallbackFiles: WORKBUDDY_CLI_FALLBACKS,
          args: ["plugin", "update", PLUGIN_SELECTOR],
        },
      ],
      verify: {
        file: "codebuddy",
        fallbackFiles: WORKBUDDY_CLI_FALLBACKS,
        args: ["plugin", "list", "--json"],
      },
    };
  }
  if (hostKey === "claude") {
    // `plugin update` needs --yes when stdin/stdout is not a TTY (always true inside the Adapter)
    return {
      commands: [
        {
          file: "claude",
          fallbackFiles: CLAUDE_CLI_FALLBACKS,
          args: ["plugin", "marketplace", "update", MARKETPLACE_NAME],
        },
        {
          file: "claude",
          fallbackFiles: CLAUDE_CLI_FALLBACKS,
          args: ["plugin", "update", PLUGIN_SELECTOR, "--yes"],
        },
      ],
      verify: {
        file: "claude",
        fallbackFiles: CLAUDE_CLI_FALLBACKS,
        args: ["plugin", "list", "--json"],
      },
    };
  }
  if (hostKey === "codex") {
    return {
      commands: [
        {
          file: "codex",
          fallbackFiles: CODEX_CLI_FALLBACKS,
          args: ["plugin", "marketplace", "upgrade", MARKETPLACE_NAME],
        },
      ],
      verify: {
        file: "codex",
        fallbackFiles: CODEX_CLI_FALLBACKS,
        args: ["plugin", "list"],
      },
    };
  }
  return null;
}

function updateExecution(hostKey) {
  return {
    type: "adapter_orchestrated",
    tool: AGENT_UPDATE_TOOL.name,
    host: hostKey,
    userRunsCommands: false,
  };
}

function normalizedHostKey(value) {
  return normalizeAgentHostKey(value);
}

export function createAgentUpdateStateStore({
  hostKey,
  stateDirectory = resolveStateDirectory(),
} = {}) {
  const safeHostKey = normalizedHostKey(hostKey);
  if (!safeHostKey) throw new TypeError("agent update state host is required");
  const directory = path.join(stateDirectory, "updates");
  const filePath = path.join(directory, `${safeHostKey}.json`);
  return {
    async read() {
      try {
        const value = JSON.parse(await fs.readFile(filePath, "utf8"));
        return value?.schemaVersion === UPDATE_STATE_VERSION ? value : null;
      } catch (error) {
        if (error?.code === "ENOENT") return null;
        return null;
      }
    },
    async write(value) {
      await fs.mkdir(directory, {recursive: true, mode: 0o700});
      await fs.chmod(directory, 0o700).catch(() => {});
      const temporaryPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(
        temporaryPath,
        `${JSON.stringify({...value, schemaVersion: UPDATE_STATE_VERSION}, null, 2)}\n`,
        {encoding: "utf8", mode: 0o600},
      );
      await fs.rename(temporaryPath, filePath);
      await fs.chmod(filePath, 0o600).catch(() => {});
    },
    async clear() {
      await fs.unlink(filePath).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
    },
  };
}

function buildUpdateState({currentVersion, latestVersion, hostKey, checkedAt, packageRoot}) {
  const comparison = compareVersions(currentVersion, latestVersion);
  if (comparison === null) {
    return {
      status: "unavailable",
      currentVersion,
      latestVersion: null,
      checkedAt,
      blocking: false,
      message: "无法识别官方版本信息，本次继续使用当前版本。",
    };
  }
  if (comparison >= 0) {
    return {
      status: comparison === 0 ? "up_to_date" : "ahead",
      currentVersion,
      latestVersion,
      checkedAt,
      blocking: false,
    };
  }
  const hostDisplayName = agentHostDisplayName(hostKey);
  if (!canUpdateAutomatically(hostKey, packageRoot)) {
    return {
      status: "manual_update_available",
      currentVersion,
      latestVersion,
      checkedAt,
      blocking: false,
      approvalRequired: false,
      message: `发现 MediaClaw Agent ${latestVersion}。${hostDisplayName} 当前使用本地接入包，请重新执行 MediaClaw 提供的安装提示完成更新。`,
      releaseUrl: `https://github.com/IvyXue18/MediaClaw-Agent/releases/tag/v${latestVersion}`,
      userGuidance: {
        stage: "manual_reinstall_required",
        host: hostKey,
        hostDisplayName,
        currentVersion,
        targetVersion: latestVersion,
      },
    };
  }
  return {
    status: "update_available",
    currentVersion,
    latestVersion,
    checkedAt,
    blocking: true,
    approvalRequired: true,
    message: `发现 MediaClaw Agent 可从 ${currentVersion} 升级到 ${latestVersion}。你只需说“升级 Agent”；安装、验版和原任务保存都由 Agent 完成。安装成功后需要完全退出并重新打开 ${hostDisplayName} 才能激活。`,
    userGuidance: {
      stage: "approval_required",
      host: hostKey,
      hostDisplayName,
      currentVersion,
      targetVersion: latestVersion,
      suggestedReply: "升级 Agent",
      steps: [
        `当前版本是 ${currentVersion}，可升级到 ${latestVersion}。`,
        "说“升级 Agent”即代表授权；不需要输入命令或再次确认。",
        `Agent 将自动安装并验版，完成后会提示完全重启 ${hostDisplayName}。`,
      ],
    },
    releaseUrl: `https://github.com/IvyXue18/MediaClaw-Agent/releases/tag/v${latestVersion}`,
    execution: updateExecution(hostKey),
    continuation: {
      required: true,
      createNewTask: false,
      projectless: true,
      openWhenSupported: false,
      restartHostRequired: true,
      reason:
        "当前宿主进程已经加载旧版 Skill 和 MCP；在同一进程中创建新任务仍可能引用旧缓存。",
      prompt: `重新打开宿主后，请先调用 mediaclaw_connection_status；只有 agentUpdate.status=activated 且 activeVersion=${latestVersion} 才继续升级前尚未完成的请求。不要要求用户重复描述需求。`,
    },
  };
}

function latestPublishedVersion(payload) {
  if (Array.isArray(payload)) {
    const release = payload.find(
      (item) => item?.draft !== true && item?.prerelease !== true,
    );
    return parseVersion(release?.tag_name)?.raw || null;
  }
  return parseVersion(payload?.version || payload?.tag_name)?.raw || null;
}

export function createAgentUpdateChecker({
  currentVersion,
  hostKey,
  manifestUrl =
    process.env.MEDIACLAW_AGENT_UPDATE_MANIFEST_URL || DEFAULT_RELEASES_URL,
  fetchImpl = globalThis.fetch,
  packageRoot = process.env.MEDIACLAW_AGENT_PACKAGE_ROOT,
} = {}) {
  if (!isSupportedAgentHost(hostKey)) throw new Error("Unsupported MediaClaw Agent host");
  let pendingCheck = null;

  async function check() {
    if (pendingCheck) return pendingCheck;
    pendingCheck = (async () => {
      const checkedAt = new Date().toISOString();
      if (process.env.MEDIACLAW_AGENT_DISABLE_UPDATE_CHECK === "1") {
        return {
          status: "disabled",
          currentVersion,
          latestVersion: null,
          checkedAt,
          blocking: false,
        };
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS);
      try {
        const response = await fetchImpl(manifestUrl, {
          headers: {
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
          },
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const manifest = await response.json();
        const latestVersion = latestPublishedVersion(manifest);
        return buildUpdateState({
          currentVersion,
          latestVersion,
          hostKey,
          checkedAt,
          packageRoot,
        });
      } catch (error) {
        return {
          status: "unavailable",
          currentVersion,
          latestVersion: null,
          checkedAt,
          blocking: false,
          message: "暂时无法检查 MediaClaw Agent 更新，本次继续使用当前版本。",
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        clearTimeout(timeout);
      }
    })();
    return pendingCheck;
  }

  return {check};
}

function appendLimited(current, chunk) {
  const next = `${current}${String(chunk || "")}`;
  return next.length <= UPDATE_OUTPUT_LIMIT
    ? next
    : next.slice(next.length - UPDATE_OUTPUT_LIMIT);
}

export function runAgentUpdateCommand(
  command,
  {
    spawnImpl = spawn,
    timeoutMs = UPDATE_COMMAND_TIMEOUT_MS,
    env = process.env,
  } = {},
) {
  const candidates = [command.file, ...(command.fallbackFiles || [])].filter(
    (value, index, values) => value && values.indexOf(value) === index,
  );

  function runCandidate(candidateIndex) {
    return new Promise((resolve) => {
      let settled = false;
      let stdout = "";
      let stderr = "";
      let child;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({...result, stdout, stderr});
      };
      const timer = setTimeout(() => {
        child?.kill?.("SIGTERM");
        finish({code: null, timedOut: true});
      }, timeoutMs);
      timer.unref?.();
      try {
        child = spawnImpl(candidates[candidateIndex], command.args, {
          shell: process.platform === "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          env,
        });
        child.stdout?.on("data", (chunk) => {
          stdout = appendLimited(stdout, chunk);
        });
        child.stderr?.on("data", (chunk) => {
          stderr = appendLimited(stderr, chunk);
        });
        child.on("error", (error) => {
          if (
            error?.code === "ENOENT" &&
            candidateIndex + 1 < candidates.length
          ) {
            settled = true;
            clearTimeout(timer);
            resolve(runCandidate(candidateIndex + 1));
            return;
          }
          finish({
            code: null,
            error: error.message,
            errorCode: error?.code || "",
            timedOut: false,
          });
        });
        child.on("close", (code, signal) => {
          finish({code, signal: signal || null, timedOut: false});
        });
      } catch (error) {
        finish({
          code: null,
          error: error instanceof Error ? error.message : String(error),
          timedOut: false,
        });
      }
    });
  }

  return runCandidate(0);
}

function findVersionInJson(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findVersionInJson(item);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const identity = [value.name, value.id, value.plugin, value.selector]
    .map((item) => String(item || "").toLowerCase())
    .join(" ");
  if (identity.includes("mediaclaw")) {
    const version = parseVersion(value.version || value.installedVersion)?.raw;
    if (version) return version;
  }
  for (const item of Object.values(value)) {
    const found = findVersionInJson(item);
    if (found) return found;
  }
  return null;
}

export function parseInstalledAgentVersion(output) {
  const text = String(output || "").trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    const version = findVersionInJson(parsed);
    if (version) return version;
  } catch {
    // Codex currently returns a human-readable table.
  }
  for (const line of text.split(/\r?\n/)) {
    if (!/mediaclaw(?:@mediaclaw-agent|-agent)/i.test(line)) continue;
    const versions = line.match(/\bv?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/g) || [];
    for (const version of versions) {
      const parsed = parseVersion(version)?.raw;
      if (parsed) return parsed;
    }
  }
  return null;
}

function normalizeCommandResult(result) {
  if (!result || typeof result !== "object") {
    return {code: null, stdout: "", stderr: "", error: "命令未返回结果"};
  }
  return {
    code: Number.isInteger(result.code) ? result.code : null,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
    error: String(result.error || ""),
    timedOut: result.timedOut === true,
  };
}

function failureMessage(result) {
  if (result.timedOut) return "命令执行超时";
  if (result.error) return result.error;
  const detail = result.stderr.trim() || result.stdout.trim();
  return detail ? detail.slice(0, 2_000) : `命令退出码 ${result.code}`;
}

export function createAgentUpdateOrchestrator({
  checker,
  hostKey,
  currentVersion,
  commandRunner = runAgentUpdateCommand,
  approvalIdFactory = () => `update_${crypto.randomUUID()}`,
  stateStore = createAgentUpdateStateStore({hostKey}),
  packageRoot = process.env.MEDIACLAW_AGENT_PACKAGE_ROOT,
} = {}) {
  if (!checker || typeof checker.check !== "function") {
    throw new TypeError("agent update checker is required");
  }
  let baseStatePromise = null;
  let approvalId = "";
  let dismissed = false;
  let fencedState = null;
  let pendingApply = null;
  let durableStatePromise = null;
  let activatedState = null;

  const hostDisplayName = agentHostDisplayName(hostKey);

  function restartGuidance(installedVersion) {
    return {
      stage: "restart_required",
      host: hostKey,
      hostDisplayName,
      installedVersion,
      suggestedReplyAfterRestart: "继续",
      steps: [
        `MediaClaw Agent ${installedVersion} 已安装并通过验版。`,
        `完全退出 ${hostDisplayName}，确保旧进程结束；不要只关闭当前对话。`,
        `重新打开 ${hostDisplayName}，回到刚才的同一对话。`,
        "发送“继续”；Agent 会确认新版本已激活并续接原任务，无需重新描述需求。",
      ],
    };
  }

  async function durableState() {
    if (activatedState) return activatedState;
    if (!durableStatePromise) {
      durableStatePromise = (async () => {
        const record = await stateStore.read();
        if (!record?.targetVersion) return null;
        if (compareVersions(currentVersion, record.targetVersion) === 0) {
          activatedState = {
            status: "activated",
            currentVersion,
            installedVersion: record.installedVersion || record.targetVersion,
            activeVersion: currentVersion,
            latestVersion: record.targetVersion,
            activatedAt: new Date().toISOString(),
            blocking: false,
            approvalRequired: false,
            oldSessionFenced: false,
            continuation: {
              required: true,
              originalGoal: String(record.originalGoal || ""),
              resumeAutomatically: true,
              suggestedUserReply: "继续",
            },
            userGuidance: {
              stage: "activated",
              host: hostKey,
              hostDisplayName,
              activeVersion: currentVersion,
              steps: [
                `已确认 MediaClaw Agent ${currentVersion} 在 ${hostDisplayName} 中完成激活。`,
                "现在继续升级前的原任务，不要求用户重新描述需求。",
              ],
            },
            message: `MediaClaw Agent 已升级并激活到 ${currentVersion}，现在可以继续升级前的原任务。`,
          };
          await stateStore.clear();
          return activatedState;
        }
        if (compareVersions(currentVersion, record.targetVersion) === -1) {
          return {
            status: "installed_restart_required",
            currentVersion,
            installedVersion: record.installedVersion || record.targetVersion,
            latestVersion: record.targetVersion,
            blocking: true,
            approvalRequired: false,
            oldSessionFenced: true,
            restartHostRequired: true,
            continuation: {
              required: true,
              createNewTask: false,
              restartHostRequired: true,
              originalGoal: String(record.originalGoal || ""),
            },
            userGuidance: restartGuidance(
              record.installedVersion || record.targetVersion,
            ),
            message: `MediaClaw Agent ${record.installedVersion || record.targetVersion} 已安装并通过验版，但当前 ${hostDisplayName} 仍在运行旧版。请完全退出并重新打开 ${hostDisplayName}，回到同一对话后发送“继续”。`,
          };
        }
        await stateStore.clear();
        return null;
      })();
    }
    return durableStatePromise;
  }

  async function baseState() {
    if (!baseStatePromise) baseStatePromise = checker.check();
    const state = await baseStatePromise;
    if (state.status === "update_available" && !approvalId) {
      approvalId = approvalIdFactory();
    }
    return state;
  }

  async function status() {
    const persisted = await durableState();
    if (persisted) return persisted;
    const state = await baseState();
    if (fencedState) return fencedState;
    if (dismissed && state.status === "update_available") {
      return {
        status: "dismissed",
        currentVersion: state.currentVersion,
        latestVersion: state.latestVersion,
        checkedAt: state.checkedAt,
        blocking: false,
        approvalRequired: false,
        message: "用户已暂不升级；本会话不会再次提示。",
      };
    }
    return state.status === "update_available"
      ? {...state, approvalId}
      : state;
  }

  async function decide({decision, approvalId: suppliedApprovalId, originalGoal} = {}) {
    const state = await baseState();
    if (state.status !== "update_available") {
      return {
        ok: false,
        error: {code: "UPDATE_NOT_AVAILABLE", message: "当前没有可执行的 Agent 更新"},
      };
    }
    if (!approvalId || suppliedApprovalId !== approvalId) {
      return {
        ok: false,
        error: {code: "UPDATE_APPROVAL_INVALID", message: "升级授权已失效，请重新检查版本"},
      };
    }
    if (decision === "reject") {
      if (fencedState) {
        return {
          ok: false,
          error: {code: "OLD_SESSION_FENCED", message: "旧会话已在升级后锁定"},
        };
      }
      dismissed = true;
      return {ok: true, agentUpdate: await status(), changedInstallation: false};
    }
    if (decision !== "approve") {
      return {
        ok: false,
        error: {code: "UPDATE_DECISION_INVALID", message: "decision 必须是 approve 或 reject"},
      };
    }
    const goal = String(originalGoal || "").trim();
    if (!goal) {
      return {
        ok: false,
        error: {code: "UPDATE_GOAL_REQUIRED", message: "升级前必须保留用户尚未完成的原始目标"},
      };
    }
    if (fencedState) {
      return {ok: true, agentUpdate: fencedState, continuation: fencedState.continuation};
    }
    if (pendingApply) return await pendingApply;
    pendingApply = (async () => {
      dismissed = false;
      const plan = updateCommandPlan(hostKey, packageRoot, state.latestVersion);
      if (!plan) {
        return {
          ok: false,
          error: {
            code: "AUTOMATIC_UPDATE_UNSUPPORTED",
            message: `${hostDisplayName} 当前不支持由 Adapter 自动更新接入包`,
          },
        };
      }
      for (let index = 0; index < plan.commands.length; index += 1) {
        const command = plan.commands[index];
        const result = normalizeCommandResult(await commandRunner(command));
        const dirtyCheckout = command.requireCleanCheckout && Boolean(result.stdout.trim());
        if (result.code !== 0 || dirtyCheckout) {
          return {
            ok: false,
            agentUpdate: {
              ...state,
              status: "failed",
              blocking: true,
              approvalRequired: true,
              approvalId,
              failedStage: `install_${index + 1}`,
              message: dirtyCheckout ? "Agent 安装目录有本地修改，请保留并整理修改后再升级。" : failureMessage(result),
            },
          };
        }
      }
      const verifyResult = normalizeCommandResult(await commandRunner(plan.verify));
      if (verifyResult.code !== 0) {
        return {
          ok: false,
          agentUpdate: {
            ...state,
            status: "failed",
            blocking: true,
            approvalRequired: true,
            approvalId,
            failedStage: "verify_command",
            message: failureMessage(verifyResult),
          },
        };
      }
      const installedVersion = parseInstalledAgentVersion(verifyResult.stdout);
      if (compareVersions(installedVersion, state.latestVersion) !== 0) {
        return {
          ok: false,
          agentUpdate: {
            ...state,
            status: "failed",
            blocking: true,
            approvalRequired: true,
            approvalId,
            failedStage: "verify_version",
            installedVersion,
            message: installedVersion
              ? `验版得到 ${installedVersion}，目标版本是 ${state.latestVersion}`
              : "验版输出中没有找到 mediaclaw@mediaclaw-agent 的安装版本",
          },
        };
      }
      // When the new version pins a different Bun engine, fetch it now so the restart starts at once.
      // Best effort: the launcher downloads (and resumes) it on the next start anyway.
      if (plan.prepare) {
        await Promise.resolve()
          .then(() => commandRunner(plan.prepare))
          .catch(() => null);
      }
      const continuation = {
        ...state.continuation,
        originalGoal: goal.slice(0, 12_000),
        hostActionRequired: true,
        hostAction: "restart_host",
      };
      const installedAt = new Date().toISOString();
      await stateStore.write({
        hostKey,
        status: "installed_restart_required",
        fromVersion: currentVersion,
        targetVersion: state.latestVersion,
        installedVersion,
        originalGoal: continuation.originalGoal,
        installedAt,
      });
      fencedState = {
        status: "installed_restart_required",
        currentVersion,
        installedVersion,
        latestVersion: state.latestVersion,
        checkedAt: state.checkedAt,
        blocking: true,
        approvalRequired: false,
        oldSessionFenced: true,
        restartHostRequired: true,
        installedAt,
        continuation,
        userGuidance: restartGuidance(installedVersion),
        message: `MediaClaw Agent ${installedVersion} 已安装并通过验版，但尚未激活。请完全退出并重新打开 ${hostDisplayName}，回到同一对话后发送“继续”；确认 activeVersion=${installedVersion} 后会续接原任务。`,
      };
      return {ok: true, agentUpdate: fencedState, continuation};
    })();
    try {
      return await pendingApply;
    } finally {
      pendingApply = null;
    }
  }

  return {
    status,
    decide,
    isSessionFenced: () => Boolean(fencedState),
  };
}
