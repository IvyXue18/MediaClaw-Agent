import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";

function waitForText(stream, pattern, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${pattern}; output=${output}`));
    }, timeoutMs);
    function onData(chunk) {
      output += chunk.toString("utf8");
      if (!pattern.test(output)) return;
      cleanup();
      resolve(output);
    }
    function cleanup() {
      clearTimeout(timer);
      stream.off("data", onData);
    }
    stream.on("data", onData);
  });
}

async function startBroker({
  port,
  stateDirectory,
  cancelTimeoutMs = 1_000,
  captureStartAckTimeoutMs = 45_000,
  watchdogIntervalMs = 5_000,
  adapterTtlMs,
  adapterSweepMs,
  announceCoalesceMs,
}) {
  const child = spawn(
    process.execPath,
    [path.resolve("plugins/mediaclaw/scripts/broker-server.mjs")],
    {
      env: {
        ...process.env,
        MEDIACLAW_AGENT_PORT: String(port),
        MEDIACLAW_AGENT_STATE_DIR: stateDirectory,
        MEDIACLAW_AGENT_CANCEL_TIMEOUT_MS: String(cancelTimeoutMs),
        MEDIACLAW_CAPTURE_START_ACK_TIMEOUT_MS: String(
          captureStartAckTimeoutMs,
        ),
        MEDIACLAW_TASK_WATCHDOG_INTERVAL_MS: String(watchdogIntervalMs),
        ...(adapterTtlMs !== undefined
          ? {MEDIACLAW_AGENT_ADAPTER_TTL_MS: String(adapterTtlMs)}
          : {}),
        ...(adapterSweepMs !== undefined
          ? {MEDIACLAW_AGENT_ADAPTER_SWEEP_MS: String(adapterSweepMs)}
          : {}),
        ...(announceCoalesceMs !== undefined
          ? {MEDIACLAW_HANDSHAKE_ANNOUNCE_COALESCE_MS: String(announceCoalesceMs)}
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  await waitForText(child.stderr, /shared Agent Broker listening/);
  return child;
}

test("an unacknowledged extension task expires and releases the next task", async (t) => {
  const port = 20500 + Math.floor(Math.random() * 400);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-start-ack-"));
  const broker = await startBroker({
    port,
    stateDirectory,
    captureStartAckTimeoutMs: 100,
    watchdogIntervalMs: 20,
  });
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });
  const registration = await registerAdapter(port);
  const extension = await connectExtension(port, registration.device.deviceId);
  t.after(() => extension.socket.close());

  const first = await callApprovedCollection(
    port,
    registration.token,
    "mediaclaw_capture_search_basic",
    {keyword: "启动不确认", limit: 1, async: true},
  );
  const firstTaskId = first.structuredContent.taskId;
  await extension.waitFor(
    (message) => message.type === "task.start" && message.taskId === firstTaskId,
  );

  const second = await callApprovedCollection(
    port,
    registration.token,
    "mediaclaw_capture_search_basic",
    {keyword: "队列继续", limit: 1, async: true},
  );
  const secondTaskId = second.structuredContent.taskId;
  const secondStart = await extension.waitFor(
    (message) => message.type === "task.start" && message.taskId === secondTaskId,
    3_000,
  );

  const expired = await callTool(
    port,
    registration.token,
    "mediaclaw_task_status",
    {taskId: firstTaskId},
  );
  assert.equal(expired.structuredContent.task.status, "failed");
  assert.equal(
    expired.structuredContent.error.code,
    "EXTENSION_TASK_START_TIMEOUT",
  );
  assert.match(expired.structuredContent.task.statusMessage, /自动终止.*释放队列/);

  extension.socket.send(JSON.stringify({
    type: "task.progress",
    taskId: secondTaskId,
    deviceId: secondStart.deviceId,
    progress: {
      status: "running",
      stage: "capture",
      message: "第二个任务已开始",
      updatedAt: new Date().toISOString(),
    },
  }));
  extension.socket.send(JSON.stringify({
    type: "task.result",
    taskId: secondTaskId,
    deviceId: secondStart.deviceId,
    response: {ok: true, data: {records: []}},
  }));
});

test("a restored workflow and its unfinished child terminate instead of blocking the queue", async (t) => {
  const port = 20900 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-workflow-restart-"));
  const statePath = path.join(stateDirectory, "tasks-v1.json");
  const now = new Date().toISOString();
  await writeFile(statePath, JSON.stringify({
    version: 1,
    tasks: [
      {
        taskId: "research-stale-workflow",
        kind: "workflow",
        status: "running",
        message: "正在补采作品详情",
        input: {},
        captureTask: null,
        owner: null,
        progress: {stage: "detail_enhancement", processedCount: 0, totalCount: 56},
        result: null,
        error: null,
        childTaskIds: ["capture-stale-workflow-child"],
        currentChildTaskId: "capture-stale-workflow-child",
        createdAt: now,
        queuedAt: now,
        startedAt: "",
        updatedAt: now,
        ttlMs: 24 * 60 * 60 * 1000,
      },
      {
        taskId: "capture-stale-workflow-child",
        kind: "capture",
        status: "running",
        message: "浏览器正在执行采集",
        input: {},
        captureTask: {mode: "enhance_records", options: {recordIds: ["record-1"]}},
        owner: null,
        progress: null,
        result: null,
        error: null,
        childTaskIds: [],
        currentChildTaskId: "",
        createdAt: now,
        queuedAt: now,
        startedAt: now,
        updatedAt: now,
        ttlMs: 24 * 60 * 60 * 1000,
      },
    ],
  }), "utf8");
  const broker = await startBroker({port, stateDirectory});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });

  const deadline = Date.now() + 3_000;
  let state;
  do {
    state = JSON.parse(await readFile(statePath, "utf8"));
    if (state.tasks?.every((task) => task.status === "failed")) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline);

  const workflow = state.tasks.find((task) => task.taskId === "research-stale-workflow");
  const child = state.tasks.find((task) => task.taskId === "capture-stale-workflow-child");
  assert.equal(workflow.status, "failed");
  assert.equal(workflow.error.code, "ORCHESTRATION_RESTARTED");
  assert.equal(child.status, "failed");
  assert.equal(child.error.code, "ORCHESTRATION_CHILD_RELEASED");
});

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
}

test("restart releases all unfinished children of stopped workflows and preserves completed evidence", async (t) => {
  const port = 21000 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-workflow-states-"));
  const statePath = path.join(stateDirectory, "tasks-v1.json");
  const now = new Date().toISOString();
  const terminal = ["succeeded", "failed", "cancelled", "input_required"];
  const unfinished = ["queued", "running", "waiting_for_extension", "cancel_pending"];
  const snapshots = [];
  for (const kind of ["workflow", "batch"]) {
    for (const status of [...unfinished, ...terminal]) {
      const taskId = `${kind}-${status}`;
      const childTaskIds = [...unfinished, ...terminal].map((childStatus) => `${taskId}:${childStatus}`);
      snapshots.push({taskId, kind, status, childTaskIds, updatedAt: now, result: {preserved: taskId}});
      for (const childStatus of [...unfinished, ...terminal]) {
        const childId = `${taskId}:${childStatus}`;
        snapshots.push({taskId: childId, kind: "capture", status: childStatus, childTaskIds: [],
          captureTask: {mode: "search_results", options: {}}, updatedAt: now, result: {preserved: childId}});
      }
    }
  }
  snapshots.push({taskId: "old-running", kind: "capture", status: "running", childTaskIds: [],
    captureTask: {mode: "search_results", options: {}}, updatedAt: new Date(Date.now() - 30 * 86400000).toISOString()});
  await writeFile(statePath, JSON.stringify({version: 1, tasks: snapshots}), "utf8");
  const broker = await startBroker({port, stateDirectory});
  t.after(async () => { await stopChild(broker); await rm(stateDirectory, {recursive: true, force: true}); });
  const restored = JSON.parse(await readFile(statePath, "utf8"));
  const tasks = new Map(restored.tasks.map((task) => [task.taskId, task]));
  for (const original of snapshots) {
    const task = tasks.get(original.taskId);
    assert.ok(task, original.taskId);
    if (original.taskId === "old-running") {
      assert.equal(task.status, "waiting_for_extension", "TTL must not remove unfinished work");
      continue;
    }
    assert.deepEqual(task.result, original.result, original.taskId);
    if (terminal.includes(original.status)) {
      assert.equal(task.status, original.status, original.taskId);
    } else {
      assert.equal(task.status, "failed", original.taskId);
      assert.equal(task.error.code, original.kind === "capture" ? "ORCHESTRATION_CHILD_RELEASED" : "ORCHESTRATION_RESTARTED", original.taskId);
    }
  }
});

test("SIGTERM flushes the acknowledged result and ignores late progress on completed work", async (t) => {
  const port = 21100 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-shutdown-flush-"));
  const broker = await startBroker({port, stateDirectory});
  t.after(async () => { await stopChild(broker); await rm(stateDirectory, {recursive: true, force: true}); });
  const registration = await registerAdapter(port);
  const extension = await connectExtension(port, registration.device.deviceId);
  t.after(() => extension.socket.close());
  const submitted = await callApprovedCollection(port, registration.token, "mediaclaw_capture_search_basic", {keyword: "保存最终结果", limit: 1, async: true});
  const taskId = submitted.structuredContent.taskId;
  const started = await extension.waitFor((message) => message.type === "task.start" && message.taskId === taskId);
  extension.socket.send(JSON.stringify({type: "task.result", taskId, deviceId: started.deviceId,
    response: {ok: true, data: {records: [{basic: {noteId: "flush-evidence", title: "完整结果"}}]}}}));
  await extension.waitFor((message) => message.type === "task.result.ack" && message.taskId === taskId);
  extension.socket.send(JSON.stringify({type: "task.progress", taskId, deviceId: started.deviceId, progress: {stage: "capture", message: "late progress"}}));
  // A second result acknowledgement establishes that the prior progress frame
  // has been processed, without using an HTTP call that itself flushes state.
  extension.socket.send(JSON.stringify({type: "task.result", taskId, deviceId: started.deviceId, response: {ok: true}}));
  const deadline = Date.now() + 3000;
  while (extension.messagesOfType("task.result.ack").filter((message) => message.taskId === taskId).length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(extension.messagesOfType("task.result.ack").filter((message) => message.taskId === taskId).length, 2);
  await stopChild(broker);
  assert.equal(broker.exitCode, 0);
  const stored = JSON.parse(await readFile(path.join(stateDirectory, "tasks-v1.json"), "utf8"));
  const task = stored.tasks.find((task) => task.taskId === taskId);
  assert.equal(task.status, "succeeded");
  assert.equal(task.result.records[0].id, "flush-evidence");
  assert.notEqual(task.message, "late progress");
});

test("shutdown persists active work without waiting for a synchronous MCP result", async (t) => {
  const port = 21200 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-shutdown-active-"));
  const broker = await startBroker({port, stateDirectory});
  t.after(async () => { await stopChild(broker); await rm(stateDirectory, {recursive: true, force: true}); });
  const registration = await registerAdapter(port);
  const extension = await connectExtension(port, registration.device.deviceId);
  t.after(() => extension.socket.close());
  const pending = callApprovedCollection(port, registration.token, "mediaclaw_capture_search_basic", {keyword: "退出保留任务", limit: 1, async: false}).catch(() => null);
  const started = await extension.waitFor((message) => message.type === "task.start");
  let timeout;
  try {
    await Promise.race([stopChild(broker), new Promise((_, reject) => { timeout = setTimeout(() => { broker.kill("SIGKILL"); reject(new Error("shutdown waited for the unfinished MCP response")); }, 3000); })]);
  } finally {
    clearTimeout(timeout);
  }
  await pending;
  assert.equal(broker.exitCode, 0);
  const stored = JSON.parse(await readFile(path.join(stateDirectory, "tasks-v1.json"), "utf8"));
  assert.equal(stored.tasks.find((task) => task.taskId === started.taskId).status, "waiting_for_extension");
});

async function post(port, pathName, payload) {
  const response = await fetch(`http://127.0.0.1:${port}${pathName}`, {
    method: "POST",
    headers: {"content-type": "application/json"},
    body: JSON.stringify(payload),
  });
  return await response.json();
}

async function registerAdapter(
  port,
  {
    hostKey = "codex",
    displayName = "Lifecycle Test Agent",
    agentChannel = "release",
  } = {},
) {
  const registration = await post(port, "/v1/adapters/register", {
    hostKey,
    displayName,
    adapterVersion: "0.3.0-rc.2",
    agentChannel,
    collectionApprovalTransport: "mcp-elicitation-v1",
    instanceId: `adapter-${Date.now()}-${Math.random()}`,
  });
  assert.equal(registration.ok, true);
  return registration;
}

async function callTool(port, token, name, args = {}) {
  return await post(port, "/v1/mcp", {
    token,
    method: "tools/call",
    params: {name, arguments: args},
  });
}

// Lifecycle cases begin from a capture the fixture user explicitly approves.
// Read-only and cancellation requests never pass through this helper.
async function callApprovedCollection(port, token, name, args = {}) {
  const pending = await callTool(port, token, name, args);
  assert.equal(pending.structuredContent?.ok, true, JSON.stringify(pending));
  assert.equal(pending.structuredContent.status, "confirmation_required");
  assert.equal(pending.structuredContent.collectionStarted, false);
  assert.equal(pending.structuredContent.taskId, undefined);
  assert.equal(pending.structuredContent.task, undefined);
  assert.equal(pending.structuredContent.plan.status, "awaiting_confirmation");
  assert.equal(typeof pending.structuredContent.plan.planId, "string");
  assert.ok(pending.structuredContent.plan.planId.length > 0);
  const confirmation = await callTool(port, token, "mediaclaw_confirm_collection", {
    planId: pending.structuredContent.plan.planId,
    decision: "approve",
    ...(args.async !== undefined ? {async: args.async} : {}),
  });
  assert.equal(confirmation.structuredContent.status, "user_approval_required");
  // Only the separate host UI response authorizes browser execution.
  return post(port, "/v1/collection-approvals/respond", {
    token, requestId: confirmation.structuredContent.approvalRequest.requestId, decision: "approve",
  });
}

async function connectExtension(
  port,
  deviceId,
  {extensionId = "test-extension", extensionVersion = "0.3.0"} = {},
) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/extension`);
  const messages = [];
  const waiters = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    messages.push(message);
    for (const waiter of [...waiters]) {
      if (!waiter.predicate(message)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, {once: true});
    socket.addEventListener("error", reject, {once: true});
  });
  const inbox = {
    socket,
    messagesOfType(type) {
      return messages.filter((message) => message.type === type);
    },
    waitFor(predicate, timeoutMs = 5_000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const waiter = {predicate, resolve, timer: null};
        waiter.timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`Timed out waiting for extension message; seen=${messages.map((item) => item.type).join(",")}`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
  socket.send(JSON.stringify({
    type: "extension.hello",
    protocolVersion: "3",
    deviceId,
    sessionId: `session-${deviceId}`,
    extensionId,
    extensionVersion,
  }));
  return inbox;
}

test("a competing extension cannot replace the authenticated extension", async (t) => {
  const port = 20980 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(
    path.join(tmpdir(), "mediaclaw-extension-selection-"),
  );
  const broker = await startBroker({port, stateDirectory});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });
  const registration = await registerAdapter(port, {agentChannel: "local"});
  const selected = await connectExtension(port, registration.device.deviceId, {
    extensionId: "local-extension",
  });
  t.after(() => selected.socket.close());

  const connected = await callTool(
    port,
    registration.token,
    "mediaclaw_connection_status",
  );
  assert.equal(connected.structuredContent.connected, true);
  assert.equal(
    connected.structuredContent.extension.extensionId,
    "local-extension",
  );

  const competing = await connectExtension(port, registration.device.deviceId, {
    extensionId: "ihclbgfnkclacfkbedkdnbpmkcdaccje",
  });
  t.after(() => competing.socket.close());
  await new Promise((resolve) => setTimeout(resolve, 50));

  const stable = await callTool(
    port,
    registration.token,
    "mediaclaw_connection_status",
  );
  assert.equal(stable.structuredContent.connected, true);
  assert.equal(stable.structuredContent.awaitingPairing, false);
  assert.equal(
    stable.structuredContent.extension.extensionId,
    "local-extension",
  );
});

test("a local Agent candidate never reports the official store extension as connected", async (t) => {
  const port = 20900 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(
    path.join(tmpdir(), "mediaclaw-local-extension-selection-"),
  );
  const broker = await startBroker({port, stateDirectory});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });
  const registration = await registerAdapter(port, {agentChannel: "local"});
  const official = await connectExtension(port, registration.device.deviceId, {
    extensionId: "ihclbgfnkclacfkbedkdnbpmkcdaccje",
  });
  t.after(() => official.socket.close());
  await new Promise((resolve) => setTimeout(resolve, 50));

  const beforeLocal = await callTool(
    port,
    registration.token,
    "mediaclaw_connection_status",
  );
  assert.equal(beforeLocal.structuredContent.connected, false);
  assert.equal(beforeLocal.structuredContent.extension, null);

  const local = await connectExtension(port, registration.device.deviceId, {
    extensionId: "local-extension",
  });
  t.after(() => local.socket.close());
  const afterLocal = await callTool(
    port,
    registration.token,
    "mediaclaw_connection_status",
  );
  assert.equal(afterLocal.structuredContent.connected, true);
  assert.equal(
    afterLocal.structuredContent.extension.extensionId,
    "local-extension",
  );
});

test("switching an Adapter to the local channel evicts an active store extension", async (t) => {
  const port = 20820 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(
    path.join(tmpdir(), "mediaclaw-local-channel-transition-"),
  );
  const broker = await startBroker({port, stateDirectory});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });
  const releaseRegistration = await registerAdapter(port);
  const official = await connectExtension(
    port,
    releaseRegistration.device.deviceId,
    {extensionId: "ihclbgfnkclacfkbedkdnbpmkcdaccje"},
  );
  t.after(() => official.socket.close());
  const releaseStatus = await callTool(
    port,
    releaseRegistration.token,
    "mediaclaw_connection_status",
  );
  assert.equal(releaseStatus.structuredContent.connected, true);

  const localRegistration = await registerAdapter(port, {
    agentChannel: "local",
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const transitioned = await callTool(
    port,
    localRegistration.token,
    "mediaclaw_connection_status",
  );
  assert.equal(transitioned.structuredContent.connected, false);
  assert.equal(transitioned.structuredContent.extension, null);

  const local = await connectExtension(port, localRegistration.device.deviceId, {
    extensionId: "local-extension",
  });
  t.after(() => local.socket.close());
  const localStatus = await callTool(
    port,
    localRegistration.token,
    "mediaclaw_connection_status",
  );
  assert.equal(localStatus.structuredContent.connected, true);
  assert.equal(
    localStatus.structuredContent.extension.extensionId,
    "local-extension",
  );
});

test("running cancellation stays working until the browser confirms success", async (t) => {
  const port = 21000 + Math.floor(Math.random() * 1000);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-cancel-"));
  let broker = await startBroker({port, stateDirectory});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });
  const registration = await registerAdapter(port);
  const extension = await connectExtension(port, registration.device.deviceId);
  t.after(() => extension.socket.close());

  const started = await callApprovedCollection(
    port,
    registration.token,
    "mediaclaw_capture_search_basic",
    {keyword: "取消确认", limit: 2, async: true},
  );
  const taskId = started.structuredContent.taskId;
  await extension.waitFor((message) => message.type === "task.start" && message.taskId === taskId);

  const cancelRequest = callTool(
    port,
    registration.token,
    "mediaclaw_cancel_task",
    {taskId},
  );
  const cancelMessage = await extension.waitFor(
    (message) => message.type === "task.cancel" && message.taskId === taskId,
  );
  const pending = await callTool(
    port,
    registration.token,
    "mediaclaw_task_status",
    {taskId},
  );
  assert.equal(pending.structuredContent.task.status, "working");
  assert.match(pending.structuredContent.task.statusMessage, /等待浏览器确认取消/);

  extension.socket.send(JSON.stringify({
    type: "task.cancel.result",
    taskId,
    deviceId: cancelMessage.deviceId,
    response: {ok: true, canceled: true},
  }));
  const cancelled = await cancelRequest;
  assert.equal(cancelled.structuredContent.canceled, true);
  assert.equal(cancelled.structuredContent.task.status, "cancelled");
});

test("cancel rejection and timeout never create a false cancelled terminal state", async (t) => {
  const port = 22000 + Math.floor(Math.random() * 1000);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-cancel-fail-"));
  let broker = await startBroker({port, stateDirectory, cancelTimeoutMs: 100});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });
  const registration = await registerAdapter(port);
  const extension = await connectExtension(port, registration.device.deviceId);
  t.after(() => extension.socket.close());

  async function start(keyword) {
    const response = await callApprovedCollection(
      port,
      registration.token,
      "mediaclaw_capture_search_basic",
      {keyword, limit: 1, async: true},
    );
    const taskId = response.structuredContent.taskId;
    await extension.waitFor((message) => message.type === "task.start" && message.taskId === taskId);
    return taskId;
  }

  const rejectedTaskId = await start("拒绝取消");
  const rejectedRequest = callTool(port, registration.token, "mediaclaw_cancel_task", {taskId: rejectedTaskId});
  const rejectedMessage = await extension.waitFor(
    (message) => message.type === "task.cancel" && message.taskId === rejectedTaskId,
  );
  extension.socket.send(JSON.stringify({
    type: "task.cancel.result",
    taskId: rejectedTaskId,
    deviceId: rejectedMessage.deviceId,
    response: {ok: false, canceled: false, reason: "capture_tab_not_found"},
  }));
  const rejected = await rejectedRequest;
  assert.equal(rejected.structuredContent.error.code, "CANCEL_REJECTED");
  assert.equal(rejected.structuredContent.task.status, "working");
  extension.socket.send(JSON.stringify({
    type: "task.result",
    taskId: rejectedTaskId,
    deviceId: rejectedMessage.deviceId,
    response: {ok: true, data: {records: []}},
  }));

  const timeoutTaskId = await start("取消超时");
  const timedOut = await callTool(port, registration.token, "mediaclaw_cancel_task", {taskId: timeoutTaskId});
  assert.equal(timedOut.structuredContent.error.code, "CANCEL_TIMEOUT");
  assert.equal(timedOut.structuredContent.task.status, "working");
});

test("an in-flight task survives a Broker process restart and resumes with the same task id", async (t) => {
  const port = 23000 + Math.floor(Math.random() * 1000);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-task-recovery-"));
  let broker = await startBroker({port, stateDirectory});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });
  const firstRegistration = await registerAdapter(port);
  const firstExtension = await connectExtension(port, firstRegistration.device.deviceId);
  const started = await callApprovedCollection(
    port,
    firstRegistration.token,
    "mediaclaw_capture_search_basic",
    {keyword: "进程恢复", idempotencyKey: "restart-once", async: true},
  );
  const taskId = started.structuredContent.taskId;
  await firstExtension.waitFor((message) => message.type === "task.start" && message.taskId === taskId);

  firstExtension.socket.close();
  await stopChild(broker);
  broker = await startBroker({port, stateDirectory});
  const secondRegistration = await registerAdapter(port);
  assert.equal(secondRegistration.device.deviceId, firstRegistration.device.deviceId);

  const restoredBeforeReconnect = await callTool(
    port,
    secondRegistration.token,
    "mediaclaw_task_status",
    {taskId},
  );
  assert.equal(restoredBeforeReconnect.structuredContent.task.status, "working");
  assert.match(restoredBeforeReconnect.structuredContent.task.statusMessage, /持久状态恢复/);

  const secondExtension = await connectExtension(port, secondRegistration.device.deviceId);
  t.after(() => secondExtension.socket.close());
  const resumed = await secondExtension.waitFor(
    (message) => message.type === "task.start" && message.taskId === taskId,
  );
  secondExtension.socket.send(JSON.stringify({
    type: "task.result",
    taskId,
    deviceId: resumed.deviceId,
    task: resumed.task,
    response: {ok: true, data: {records: [{basic: {noteId: "one", title: "只完成一次"}}]}},
  }));

  const deadline = Date.now() + 3_000;
  let completed;
  do {
    completed = await callTool(port, secondRegistration.token, "mediaclaw_task_status", {taskId});
    if (completed.structuredContent.task.status === "completed") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  assert.equal(completed.structuredContent.task.status, "completed");
  assert.equal(completed.structuredContent.result.records.length, 1);

  const idempotent = await callApprovedCollection(
    port,
    secondRegistration.token,
    "mediaclaw_capture_search_basic",
    {keyword: "进程恢复", idempotencyKey: "restart-once", async: true},
  );
  assert.equal(idempotent.structuredContent.taskId, taskId);
});

test("a restored in-flight task is never reported cancelled without browser confirmation", async (t) => {
  const port = 24000 + Math.floor(Math.random() * 1000);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-restart-cancel-"));
  let broker = await startBroker({port, stateDirectory});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });
  const firstRegistration = await registerAdapter(port);
  const firstExtension = await connectExtension(port, firstRegistration.device.deviceId);
  const started = await callApprovedCollection(
    port,
    firstRegistration.token,
    "mediaclaw_capture_search_basic",
    {keyword: "恢复后取消", idempotencyKey: "restart-cancel", async: true},
  );
  const taskId = started.structuredContent.taskId;
  await firstExtension.waitFor(
    (message) => message.type === "task.start" && message.taskId === taskId,
  );

  firstExtension.socket.close();
  await stopChild(broker);
  broker = await startBroker({port, stateDirectory});
  const secondRegistration = await registerAdapter(port);

  const disconnectedCancel = await callTool(
    port,
    secondRegistration.token,
    "mediaclaw_cancel_task",
    {taskId},
  );
  assert.equal(
    disconnectedCancel.structuredContent.error.code,
    "EXTENSION_DISCONNECTED",
  );
  assert.equal(disconnectedCancel.structuredContent.task.status, "working");

  const secondExtension = await connectExtension(
    port,
    secondRegistration.device.deviceId,
  );
  t.after(() => secondExtension.socket.close());
  await secondExtension.waitFor(
    (message) => message.type === "task.start" && message.taskId === taskId,
  );
  const cancelRequest = callTool(
    port,
    secondRegistration.token,
    "mediaclaw_cancel_task",
    {taskId},
  );
  const cancelMessage = await secondExtension.waitFor(
    (message) => message.type === "task.cancel" && message.taskId === taskId,
  );
  secondExtension.socket.send(JSON.stringify({
    type: "task.cancel.result",
    taskId,
    deviceId: cancelMessage.deviceId,
    response: {ok: true, canceled: true},
  }));
  const cancelled = await cancelRequest;
  assert.equal(cancelled.structuredContent.canceled, true);
  assert.equal(cancelled.structuredContent.task.status, "cancelled");
});


test("legacy captures without approval cannot resume or block a confirmed task after restart", async (t) => {
  const port = 25000 + Math.floor(Math.random() * 1000);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-legacy-consent-"));
  const statePath = path.join(stateDirectory, "tasks-v1.json");
  let broker = await startBroker({port, stateDirectory});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });
  const firstRegistration = await registerAdapter(port);
  const firstExtension = await connectExtension(port, firstRegistration.device.deviceId);
  t.after(() => firstExtension.socket.close());

  const approved = await callApprovedCollection(
    port,
    firstRegistration.token,
    "mediaclaw_capture_search_basic",
    {keyword: "已确认的恢复任务", limit: 1, async: true},
  );
  const approvedTaskId = approved.structuredContent.taskId;
  await firstExtension.waitFor(
    (message) => message.type === "task.start" && message.taskId === approvedTaskId,
  );
  firstExtension.socket.close();
  await stopChild(broker);

  const saved = JSON.parse(await readFile(statePath, "utf8"));
  const approvedSnapshot = saved.tasks.find((task) => task.taskId === approvedTaskId);
  assert.ok(approvedSnapshot.collectionConsent.planId);
  assert.equal(approvedSnapshot.collectionConsent.ownerDeviceId, firstRegistration.device.deviceId);

  // Model pre-gate queued and running snapshots without ever starting real work.
  // Put both before the legitimately approved task to exercise queue advancement.
  const {collectionConsent, ...legacyTemplate} = approvedSnapshot;
  const legacySnapshots = ["queued", "running"].flatMap((status) => [false, true].map((oldReceipt) => {
    const taskId = `capture-legacy-unconfirmed-${status}-${oldReceipt}`;
    return {
      ...legacyTemplate,
      taskId,
      status,
      idempotencyKey: "",
      collectionConsent: oldReceipt ? {planId: collectionConsent.planId, ownerDeviceId: collectionConsent.ownerDeviceId, confirmedAt: collectionConsent.confirmedAt} : null,
      input: {keyword: `旧版无确认 ${status}`, limit: 1},
      captureTask: {
        ...legacyTemplate.captureTask,
        taskId,
        keyword: `旧版无确认 ${status}`,
      },
    };
  }));
  const confirmationSnapshot = saved.tasks.find((task) => task.kind === "confirmation" && task.currentChildTaskId === approvedTaskId);
  assert.ok(confirmationSnapshot);
  await writeFile(statePath, JSON.stringify({
    ...saved,
    tasks: [...legacySnapshots, approvedSnapshot, confirmationSnapshot],
  }), "utf8");

  broker = await startBroker({port, stateDirectory});
  const registration = await registerAdapter(port);
  assert.equal(registration.device.deviceId, firstRegistration.device.deviceId);
  const extension = await connectExtension(port, registration.device.deviceId);
  t.after(() => extension.socket.close());
  const resumed = await extension.waitFor(
    (message) => message.type === "task.start" && message.taskId === approvedTaskId,
  );

  for (const legacy of legacySnapshots) {
    const response = await callTool(port, registration.token, "mediaclaw_task_status", {
      taskId: legacy.taskId,
    });
    assert.equal(response.structuredContent.task.status, "input_required");
    assert.equal(response.structuredContent.error.code, "COLLECTION_CONFIRMATION_REQUIRED");
    assert.match(response.structuredContent.task.statusMessage, /未启动.*等待用户确认/);
  }
  assert.deepEqual(
    extension.messagesOfType("task.start").map((message) => message.taskId),
    [approvedTaskId],
  );

  extension.socket.send(JSON.stringify({
    type: "task.result",
    taskId: approvedTaskId,
    deviceId: resumed.deviceId,
    task: resumed.task,
    response: {
      ok: true,
      data: {records: [{basic: {noteId: "approved-one", title: "仅执行已确认任务"}}]},
    },
  }));
  await extension.waitFor(
    (message) => message.type === "task.result.ack" && message.taskId === approvedTaskId,
  );
  const completed = await callTool(port, registration.token, "mediaclaw_task_status", {
    taskId: approvedTaskId,
  });
  assert.equal(completed.structuredContent.task.status, "completed");
  assert.equal(completed.structuredContent.result.records[0].title, "仅执行已确认任务");
  const restoredConfirmation = await callTool(port, registration.token, "mediaclaw_task_status", {taskId: confirmationSnapshot.taskId});
  assert.equal(restoredConfirmation.structuredContent.task.status, "completed");
  assert.deepEqual(
    extension.messagesOfType("task.start").map((message) => message.taskId),
    [approvedTaskId],
  );
});

// A deep batch parent exists only in the Broker; the browser only knows its
// current_note children. Cancelling the parent must stop the current child and
// settle the parent locally instead of asking the browser about the parent id.
const DEEP_BATCH_URLS = [
  "https://www.douyin.com/video/7400000000000000001",
  "https://www.douyin.com/video/7400000000000000002",
];

async function startTwoItemDeepBatch(t, portBase, {cancelTimeoutMs = 1_000} = {}) {
  const port = portBase + Math.floor(Math.random() * 400);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-deep-batch-cancel-"));
  const broker = await startBroker({port, stateDirectory, cancelTimeoutMs});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });
  const registration = await registerAdapter(port);
  const extension = await connectExtension(port, registration.device.deviceId);
  t.after(() => extension.socket.close());
  const started = await callApprovedCollection(
    port,
    registration.token,
    "mediaclaw_deep_collect",
    {urls: DEEP_BATCH_URLS, async: true},
  );
  const batchId = started.structuredContent.taskId;
  assert.match(batchId, /^batch/);
  const first = await extension.waitFor((message) => message.type === "task.start");
  extension.socket.send(JSON.stringify({
    type: "task.result",
    taskId: first.taskId,
    deviceId: first.deviceId,
    response: {ok: true, data: {records: [{basic: {noteId: "deep-one", title: "第一条"}}]}},
  }));
  const second = await extension.waitFor(
    (message) => message.type === "task.start" && message.taskId !== first.taskId,
  );
  const status = (taskId) => callTool(port, registration.token, "mediaclaw_task_status", {taskId});
  const cancel = (taskId) => callTool(port, registration.token, "mediaclaw_cancel_task", {taskId});
  const waitingTaskCount = async () =>
    (await callTool(port, registration.token, "mediaclaw_connection_status", {})).structuredContent.waitingTaskCount;
  return {port, registration, extension, batchId, first, second, status, cancel, waitingTaskCount};
}

async function waitForTaskStatus(read, taskId, expected, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await read(taskId);
    if (response.structuredContent.task.status === expected) return response;
    if (Date.now() > deadline) {
      throw new Error(`task ${taskId} stayed ${response.structuredContent.task.status}, expected ${expected}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("cancelling a deep batch parent stops the running child and settles the parent in the Broker", async (t) => {
  const f = await startTwoItemDeepBatch(t, 26000);
  const cancelRequest = f.cancel(f.batchId);
  const childCancel = await f.extension.waitFor(
    (message) => message.type === "task.cancel" && message.taskId === f.second.taskId,
  );
  const pending = await f.status(f.batchId);
  assert.equal(pending.structuredContent.task.status, "working");
  f.extension.socket.send(JSON.stringify({
    type: "task.cancel.result",
    taskId: f.second.taskId,
    deviceId: childCancel.deviceId,
    response: {ok: true, canceled: true},
  }));
  const cancelled = await cancelRequest;
  assert.equal(cancelled.structuredContent.ok, true);
  assert.equal(cancelled.structuredContent.canceled, true);
  assert.equal(cancelled.structuredContent.task.status, "cancelled");
  assert.match(cancelled.structuredContent.task.statusMessage, /批量任务已停止/);
  assert.equal(
    f.extension.messagesOfType("task.cancel").some((message) => message.taskId === f.batchId),
    false,
  );

  const parent = await f.status(f.batchId);
  assert.equal(parent.structuredContent.task.status, "cancelled");
  assert.equal(parent.structuredContent.result.cancelled, true);
  assert.equal(parent.structuredContent.result.results.length, 1);
  assert.equal(parent.structuredContent.result.remainingCount, 1);
  assert.equal(parent.structuredContent.progress.processedCount, 1);
  assert.equal(parent.structuredContent.progress.totalCount, 2);
  const child = await f.status(f.second.taskId);
  assert.equal(child.structuredContent.task.status, "cancelled");
  // The confirmation pointer follows the parent completion; nothing stays waiting.
  assert.equal(await f.waitingTaskCount(), 0);
  // A repeated cancel returns the settled parent unchanged.
  const repeated = await f.cancel(f.batchId);
  assert.equal(repeated.structuredContent.canceled, false);
  assert.equal(repeated.structuredContent.task.status, "cancelled");
});

test("cancelling a deep batch after it succeeded leaves it unchanged", async (t) => {
  const f = await startTwoItemDeepBatch(t, 26400);
  f.extension.socket.send(JSON.stringify({
    type: "task.result",
    taskId: f.second.taskId,
    deviceId: f.second.deviceId,
    response: {ok: true, data: {records: [{basic: {noteId: "deep-two", title: "第二条"}}]}},
  }));
  const done = await waitForTaskStatus(f.status, f.batchId, "completed");
  const cancelled = await f.cancel(f.batchId);
  assert.equal(cancelled.structuredContent.ok, true);
  assert.equal(cancelled.structuredContent.canceled, false);
  assert.equal(cancelled.structuredContent.task.status, "completed");
  assert.equal(f.extension.messagesOfType("task.cancel").length, 0);
  const after = await f.status(f.batchId);
  assert.equal(after.structuredContent.task.status, "completed");
  assert.deepEqual(after.structuredContent.result, done.structuredContent.result);
  assert.equal(await f.waitingTaskCount(), 0);
});

test("a rejected child cancel restores the deep batch parent and returns the rejection", async (t) => {
  const f = await startTwoItemDeepBatch(t, 26800);
  const cancelRequest = f.cancel(f.batchId);
  const childCancel = await f.extension.waitFor(
    (message) => message.type === "task.cancel" && message.taskId === f.second.taskId,
  );
  f.extension.socket.send(JSON.stringify({
    type: "task.cancel.result",
    taskId: f.second.taskId,
    deviceId: childCancel.deviceId,
    response: {ok: false, canceled: false, reason: "capture_tab_not_found"},
  }));
  const rejected = await cancelRequest;
  assert.equal(rejected.structuredContent.ok, false);
  assert.equal(rejected.structuredContent.canceled, false);
  assert.equal(rejected.structuredContent.error.code, "CANCEL_REJECTED");
  assert.equal(rejected.structuredContent.task.status, "working");
  assert.doesNotMatch(rejected.structuredContent.task.statusMessage, /停止|取消/);
  assert.equal(
    f.extension.messagesOfType("task.cancel").some((message) => message.taskId === f.batchId),
    false,
  );

  // The batch keeps running and finishes normally once the browser completes.
  f.extension.socket.send(JSON.stringify({
    type: "task.result",
    taskId: f.second.taskId,
    deviceId: f.second.deviceId,
    response: {ok: true, data: {records: [{basic: {noteId: "deep-two", title: "第二条"}}]}},
  }));
  const done = await waitForTaskStatus(f.status, f.batchId, "completed");
  assert.equal(done.structuredContent.result.successCount, 2);
  assert.equal(await f.waitingTaskCount(), 0);
});

test("a child that completes during the parent cancel keeps its result and the batch still stops", async (t) => {
  const f = await startTwoItemDeepBatch(t, 27200);
  const cancelRequest = f.cancel(f.batchId);
  await f.extension.waitFor(
    (message) => message.type === "task.cancel" && message.taskId === f.second.taskId,
  );
  f.extension.socket.send(JSON.stringify({
    type: "task.result",
    taskId: f.second.taskId,
    deviceId: f.second.deviceId,
    response: {ok: true, data: {records: [{basic: {noteId: "deep-two", title: "第二条"}}]}},
  }));
  const cancelled = await cancelRequest;
  assert.equal(cancelled.structuredContent.canceled, true);
  assert.equal(cancelled.structuredContent.task.status, "cancelled");
  const parent = await f.status(f.batchId);
  assert.equal(parent.structuredContent.result.results.length, 2);
  assert.equal(parent.structuredContent.result.remainingCount, 0);
  assert.equal(await f.waitingTaskCount(), 0);
});

test("stop_active_tasks stops every running task this device's Agent started, with no task id", async (t) => {
  const f = await startTwoItemDeepBatch(t, 26400);
  const stopping = callTool(f.port, f.registration.token, "mediaclaw_stop_active_tasks", {});
  const childCancel = await f.extension.waitFor(
    (message) => message.type === "task.cancel" && message.taskId === f.second.taskId,
  );
  f.extension.socket.send(JSON.stringify({
    type: "task.cancel.result",
    taskId: f.second.taskId,
    deviceId: childCancel.deviceId,
    response: {ok: true, canceled: true},
  }));
  const stopped = await stopping;
  assert.equal(stopped.structuredContent.ok, true, JSON.stringify(stopped.structuredContent));
  assert.ok(stopped.structuredContent.stoppedCount >= 1);
  assert.ok(stopped.structuredContent.stopped.some((item) => item.taskId === f.batchId));
  assert.match(stopped.structuredContent.message, /已停止 \d+ 个任务/);
  await waitForTaskStatus(f.status, f.batchId, "cancelled");

  const again = await callTool(f.port, f.registration.token, "mediaclaw_stop_active_tasks", {});
  assert.equal(again.structuredContent.stoppedCount, 0);
  assert.equal(again.structuredContent.message, "当前没有正在运行的任务。");
});

test("stopping one Agent's tasks leaves another device's tasks running", async (t) => {
  const f = await startTwoItemDeepBatch(t, 26800);
  const other = await registerAdapter(f.port);
  const stopped = await callTool(f.port, other.token, "mediaclaw_stop_active_tasks", {});
  assert.equal(stopped.structuredContent.stoppedCount, 0);
  const status = await f.status(f.batchId);
  assert.equal(status.structuredContent.task.status, "working");
});

test("an interrupted request stops only the tasks its conversation started after it began", async (t) => {
  const f = await startTwoItemDeepBatch(t, 27200);
  const before = new Date(Date.now() + 60_000).toISOString();
  const none = await post(f.port, "/v1/mcp", {token: f.registration.token, method: "mediaclaw/stop-request-tasks", params: {since: before}});
  assert.equal(none.stoppedCount, 0, "tasks started before the interrupted request are left alone");

  const since = new Date(Date.now() - 60_000).toISOString();
  const stopping = post(f.port, "/v1/mcp", {token: f.registration.token, method: "mediaclaw/stop-request-tasks", params: {since}});
  const childCancel = await f.extension.waitFor(
    (message) => message.type === "task.cancel" && message.taskId === f.second.taskId,
  );
  f.extension.socket.send(JSON.stringify({
    type: "task.cancel.result",
    taskId: f.second.taskId,
    deviceId: childCancel.deviceId,
    response: {ok: true, canceled: true},
  }));
  const stopped = await stopping;
  assert.ok(stopped.stoppedCount >= 1, JSON.stringify(stopped));
  await waitForTaskStatus(f.status, f.batchId, "cancelled");

  const invalid = await post(f.port, "/v1/mcp", {token: f.registration.token, method: "mediaclaw/stop-request-tasks", params: {since: "not a date"}});
  assert.equal(invalid.ok, false);
});

test("re-registering adapters for an authenticated host does not re-announce device.hello or drop the session", async (t) => {
  const port = 27400 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-no-rehandshake-"));
  const broker = await startBroker({port, stateDirectory});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });

  const first = await registerAdapter(port, {
    hostKey: "workbuddy",
    displayName: "MediaClaw Agent (WorkBuddy)",
  });
  const extension = await connectExtension(port, first.device.deviceId);
  t.after(() => extension.socket.close());
  await extension.waitFor((message) => message.type === "broker.hello");
  const initialStatus = await callTool(port, first.token, "mediaclaw_connection_status");
  assert.equal(initialStatus.structuredContent.connected, true);
  const initialSessionId = initialStatus.structuredContent.extension.sessionId;
  const initialHelloCount = extension.messagesOfType("device.hello").length;

  for (let index = 0; index < 3; index += 1) {
    const next = await registerAdapter(port, {
      hostKey: "workbuddy",
      displayName: "MediaClaw Agent (WorkBuddy)",
    });
    const status = await callTool(port, next.token, "mediaclaw_connection_status");
    assert.equal(status.structuredContent.connected, true);
    assert.equal(status.structuredContent.extension.sessionId, initialSessionId);
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(
    extension.messagesOfType("device.hello").length,
    initialHelloCount,
    "already-authenticated host must not trigger redundant device.hello handshakes",
  );

  await registerAdapter(port, {
    hostKey: "workbuddy",
    displayName: "WorkBuddy Updated",
  });
  const updatedHello = await extension.waitFor(
    (message) =>
      message.type === "device.hello" &&
      message.device?.displayName === "WorkBuddy Updated",
    2_000,
  );
  assert.equal(updatedHello.device.deviceId, first.device.deviceId);
});

test("short-lived adapters keep the session during the TTL grace window and send device.offline once after expiry", async (t) => {
  const port = 27500 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-adapter-grace-"));
  const broker = await startBroker({
    port,
    stateDirectory,
    adapterTtlMs: 250,
    adapterSweepMs: 50,
  });
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });

  const first = await registerAdapter(port, {hostKey: "workbuddy"});
  const extension = await connectExtension(port, first.device.deviceId);
  t.after(() => extension.socket.close());
  await extension.waitFor((message) => message.type === "broker.hello");
  const initialHelloCount = extension.messagesOfType("device.hello").length;

  await post(port, "/v1/adapters/unregister", {token: first.token});
  await new Promise((resolve) => setTimeout(resolve, 110));
  assert.equal(extension.messagesOfType("device.offline").length, 0);

  const second = await registerAdapter(port, {hostKey: "workbuddy"});
  const status = await callTool(port, second.token, "mediaclaw_connection_status");
  assert.equal(status.structuredContent.connected, true);
  assert.equal(extension.messagesOfType("device.hello").length, initialHelloCount);

  await post(port, "/v1/adapters/unregister", {token: second.token});
  await extension.waitFor(
    (message) => message.type === "device.offline" && message.deviceId === first.device.deviceId,
    2_000,
  );
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(
    extension.messagesOfType("device.offline").length,
    1,
    "expired host must emit device.offline only once instead of every sweep tick",
  );
});

test("mediaclaw_connection_status waits briefly for an in-flight handshake and returns promptly on awaiting_approval", async (t) => {
  const port = 27600 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-handshake-wait-"));
  const broker = await startBroker({port, stateDirectory});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });

  const socket = new WebSocket(`ws://127.0.0.1:${port}/extension`);
  t.after(() => socket.close());
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, {once: true});
    socket.addEventListener("error", reject, {once: true});
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.type !== "device.hello") return;
    if (message.device?.host === "workbuddy") {
      setTimeout(() => {
        socket.send(JSON.stringify({
          type: "extension.hello",
          protocolVersion: "3",
          deviceId: message.device.deviceId,
          sessionId: `session-${message.device.deviceId}`,
          extensionId: "test-extension",
          extensionVersion: "0.4.2",
        }));
      }, 80);
    } else if (message.device?.host === "codex") {
      setTimeout(() => {
        socket.send(JSON.stringify({
          type: "pairing.awaiting_approval",
          deviceId: message.device.deviceId,
        }));
      }, 40);
    }
  });

  const workbuddy = await registerAdapter(port, {hostKey: "workbuddy"});
  const connected = await callTool(port, workbuddy.token, "mediaclaw_connection_status");
  assert.equal(connected.structuredContent.connected, true);
  assert.equal(connected.structuredContent.awaitingPairing, false);

  const startedAt = Date.now();
  const codex = await registerAdapter(port, {hostKey: "codex"});
  const pending = await callTool(port, codex.token, "mediaclaw_connection_status");
  assert.equal(pending.structuredContent.connected, false);
  assert.equal(pending.structuredContent.awaitingPairing, true);
  assert.ok(Date.now() - startedAt < 1_000, "awaiting_approval should settle status check immediately");
});

test("re-registering an unapproved host immediately after awaiting_approval can re-initiate pairing", async (t) => {
  const port = 27700 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-re-pair-"));
  const broker = await startBroker({port, stateDirectory, announceCoalesceMs: 5_000});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });

  const socket = new WebSocket(`ws://127.0.0.1:${port}/extension`);
  t.after(() => socket.close());
  let helloCount = 0;
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.type !== "device.hello") return;
    helloCount += 1;
    if (helloCount === 1) {
      socket.send(JSON.stringify({
        type: "pairing.awaiting_approval",
        deviceId: message.device.deviceId,
      }));
    } else {
      socket.send(JSON.stringify({
        type: "extension.hello",
        protocolVersion: "3",
        deviceId: message.device.deviceId,
        sessionId: `session-${helloCount}`,
        extensionId: "test-extension",
        extensionVersion: "0.4.2",
      }));
    }
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, {once: true});
    socket.addEventListener("error", reject, {once: true});
  });

  const first = await registerAdapter(port, {hostKey: "codex"});
  const pending = await callTool(port, first.token, "mediaclaw_connection_status");
  assert.equal(pending.structuredContent.connected, false);
  assert.equal(pending.structuredContent.awaitingPairing, true);

  // Immediately re-register inside the 5s coalesce window (e.g. after user rejected or card expired).
  const second = await registerAdapter(port, {hostKey: "codex"});
  const recovered = await callTool(port, second.token, "mediaclaw_connection_status");
  assert.equal(recovered.structuredContent.connected, true);
  assert.equal(helloCount, 2);
});

test("extension takeover clears stale sessions from the previous socket before re-announcing returning hosts", async (t) => {
  const port = 27800 + Math.floor(Math.random() * 80);
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mediaclaw-takeover-"));
  const broker = await startBroker({port, stateDirectory});
  t.after(async () => {
    await stopChild(broker);
    await rm(stateDirectory, {recursive: true, force: true});
  });

  const hostA = await registerAdapter(port, {hostKey: "workbuddy"});
  const hostB = await registerAdapter(port, {hostKey: "codex"});
  const oldExt = await connectExtension(port, hostA.device.deviceId, {extensionId: "same-ext"});
  t.after(() => oldExt.socket.close());
  await oldExt.waitFor((message) => message.type === "broker.hello");
  assert.equal((await callTool(port, hostA.token, "mediaclaw_connection_status")).structuredContent.connected, true);

  // Host A unregisters into its grace window; a newer socket for the same extension takes over via host B.
  await post(port, "/v1/adapters/unregister", {token: hostA.token});
  const newExt = await connectExtension(port, hostB.device.deviceId, {extensionId: "same-ext"});
  t.after(() => newExt.socket.close());
  await newExt.waitFor((message) => message.type === "broker.hello");
  assert.equal((await callTool(port, hostB.token, "mediaclaw_connection_status")).structuredContent.connected, true);

  // Host A returns during its grace window: the new socket must receive device.hello (not reuse oldExt's session).
  await registerAdapter(port, {hostKey: "workbuddy"});
  const announcedToNewExt = await newExt.waitFor(
    (message) => message.type === "device.hello" && message.device?.deviceId === hostA.device.deviceId,
    2_000,
  );
  assert.equal(announcedToNewExt.device.deviceId, hostA.device.deviceId);
});
