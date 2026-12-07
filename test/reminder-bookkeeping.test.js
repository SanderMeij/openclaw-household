import test from "node:test";
import assert from "node:assert/strict";
import { createHouseholdService } from "../src/service.js";
import { createReminderReader } from "../src/reminder-read.js";
import { REMINDER_HISTORY_LIMIT } from "../src/reminder-bookkeeping.js";
import { SETTINGS, memoryStore, authority, hostConfig, hostContext } from "./helpers.js";
import { registerHousehold, TOOL_SCHEMAS } from "../src/adapter.js";

const AT = "2026-10-25T09:00:00.000Z";
function setup() {
  const store = memoryStore();
  let now = new Date("2026-10-19T12:00:00.000Z"), index = 0;
  const service = createHouseholdService(store, SETTINGS, () => now);
  const actor = authority();
  const call = (kind, input, callId = `reminder-${++index}`) => service.execute(kind, input, actor, callId);
  const task = (id = "chore") => store.peek().tasks[id];
  return { store, actor, call, task, now(value) { now = new Date(value); },
    define: (extra = {}) => call("task", { action: "define", taskId: "chore", label: "Example chore", recurrence: "once", dueDate: "2026-10-25", reminderRequested: true, ...extra }),
    report: (extra = {}, callId) => call("task", { action: "record_reminder", taskId: "chore", expectedVersion: task().version, ...extra }, callId),
    schedule: (extra = {}, callId) => call("task", { action: "record_reminder", taskId: "chore", expectedVersion: task().version,
      status: "scheduled", jobId: "native-example", scheduledAt: AT, ...extra }, callId),
    archive: () => call("task", { action: "archive", taskId: "chore", expectedVersion: task().version }),
  };
}

test("a completed never-linked one-off can close pending disable without a fabricated job id", async () => {
  const s = setup(); await s.define();
  await s.call("task", { action: "complete", taskId: "chore", completedDate: "2026-10-19", expectedVersion: 1 });
  const before = s.task();
  assert.equal((await s.call("read", { section: "pending" })).intents.length, 1);
  const saved = await s.report({ status: "not_required", reason: "no_recorded_job" });
  assert.equal(saved.task.version, before.version + 1);
  assert.equal(saved.task.reminderReference.jobId, null);
  assert.equal(saved.task.reminderReference.status, "not_required");
  assert.equal(saved.task.reminderReference.reportedBy, s.actor.sender);
  assert.equal(saved.task.reminderReference.observedAt, "2026-10-19T12:00:00.000Z");
  assert.deepEqual(saved.task.lastCompleted, before.lastCompleted);
  assert.equal(saved.task.active, false); assert.equal(saved.task.nextDueDate, null);
  assert.equal((await s.call("read", { section: "pending" })).intents.length, 0);
  assert.equal(s.store.peek().outbox.chore.status, "reported_not_required");
  assert.equal(s.store.peek().outbox.chore.taskVersion, saved.task.version);
  const view = (await s.call("read", { section: "reminders" })).reminders[0];
  assert.equal(view.status, "not_required"); assert.equal(view.schedulerVerified, false);
});

test("archiving a task-only record creates no unnecessary disable work", async () => {
  const s = setup(); await s.define({ dueDate: undefined, reminderRequested: undefined }); await s.archive();
  await assert.rejects(s.report({ status: "not_required", reason: "no_recorded_job" }), { code: "SCHEDULE_CONFLICT" });
  assert.equal(s.task().lastCompleted, null);
  assert.equal((await s.call("read", {})).pendingReminderIntents, 0);
});

test("an absent old job is preserved as history, not falsely recorded as disabled", async () => {
  const s = setup(); await s.define(); await s.schedule();
  const old = structuredClone(s.task().reminderReference);
  await s.archive();
  await s.report({ status: "not_required", reason: "job_absent", jobId: "native-example" });
  assert.deepEqual(s.task().reminderHistory, [old]);
  assert.equal(s.task().reminderReference.previousJobId, "native-example");
  assert.equal(s.task().reminderReference.reason, "job_absent");
  assert.equal(s.task().reminderReference.scheduledAt, null);
});

async function sharedReplacement() {
  const s = setup(); await s.define(); await s.schedule(); await s.archive();
  await s.define({ taskId: "replacement", recurrence: "recurring", intervalDays: 28 });
  await s.call("task", { action: "record_reminder", taskId: "replacement", expectedVersion: 1,
    status: "scheduled", jobId: "native-example", scheduledAt: AT });
  return s;
}

test("shared replacement references cannot be disabled or reported absent; retiring the old link preserves the live replacement", async () => {
  const s = await sharedReplacement(), replacement = structuredClone(s.task("replacement"));
  for (const input of [
    { status: "disabled", jobId: "native-example" },
    { status: "not_required", reason: "job_absent", jobId: "native-example" },
    { status: "not_required", reason: "no_recorded_job" },
    { status: "not_required", reason: "reassigned", jobId: "native-example", replacementTaskId: "chore", expectedReplacementVersion: s.task().version },
  ]) await assert.rejects(s.report(input), { code: "SCHEDULE_CONFLICT" });
  const input = { status: "not_required", reason: "reassigned", jobId: "native-example", replacementTaskId: "replacement", expectedReplacementVersion: replacement.version };
  await assert.rejects(s.report({ ...input, expectedReplacementVersion: 1 }), { code: "VERSION_CONFLICT" });
  await s.report(input);
  assert.deepEqual(s.task("replacement"), replacement);
  assert.equal(s.task().reminderReference.jobId, null);
  assert.equal(s.task().reminderReference.previousJobId, "native-example");
  assert.equal(s.task().reminderHistory[0].jobId, "native-example");
});

test("reassignment fails if the replacement changed, has a stale schedule or the shared reference is ambiguous", async () => {
  for (const mutate of [
    state => { state.tasks.replacement.active = false; },
    state => { state.tasks.replacement.reminderReference.scheduledAt = "2026-10-26T09:00:00.000Z"; },
    state => { state.tasks.third = { ...structuredClone(state.tasks.replacement), id: "third" }; },
  ]) {
    const s = await sharedReplacement(), state = s.store.peek(); mutate(state); s.store.corrupt(state);
    const before = s.store.peek();
    await assert.rejects(s.report({ status: "not_required", reason: "reassigned", jobId: "native-example", replacementTaskId: "replacement", expectedReplacementVersion: 2 }), { code: "SCHEDULE_CONFLICT" });
    assert.deepEqual(s.store.peek(), before);
  }
});

test("a replacement report racing reassignment wins without letting the stale retirement overwrite it", async () => {
  const s = await sharedReplacement(), old = structuredClone(s.task());
  const compare = s.store.compareAndApply;
  let raced = false;
  s.store.compareAndApply = async (...args) => {
    if (!raced) {
      raced = true;
      await s.call("task", { action: "record_reminder", taskId: "replacement", expectedVersion: 2,
        status: "scheduled", jobId: "native-example", scheduledAt: AT });
    }
    return compare(...args);
  };
  await assert.rejects(s.report({ status: "not_required", reason: "reassigned", jobId: "native-example",
    replacementTaskId: "replacement", expectedReplacementVersion: 2 }), { code: "VERSION_CONFLICT" });
  assert.deepEqual(s.task(), old);
  assert.equal(s.task("replacement").version, 3);
  assert.equal(s.task("replacement").reminderReference.status, "scheduled");
  assert.equal(s.store.peek().outbox.chore.status, "pending");
});

test("delivery report preserves schedule and chore truth while reads distinguish future, past-unverified and reported delivered", async () => {
  const s = setup(); await s.define({ recurrence: "recurring", intervalDays: 7 }); await s.schedule();
  const future = (await s.call("read", { section: "tasks" })).tasks[0].reminderSummary;
  assert.equal(future.status, "scheduled_future"); assert.equal(future.schedulerVerified, false);
  const before = s.task();
  s.now("2026-10-26T12:00:00.000Z");
  assert.equal((await s.call("read", { section: "reminders" })).reminders[0].status, "scheduled_past_unverified");
  await s.report({ status: "delivered", jobId: "native-example", scheduledAt: AT, runAt: "2026-10-25T09:00:00.124Z", runId: "native-run-example" });
  const after = s.task();
  assert.equal(after.active, true); assert.equal(after.nextDueDate, before.nextDueDate);
  assert.deepEqual(after.lastCompleted, before.lastCompleted);
  assert.equal(after.reminderReference.scheduledAt, AT); assert.equal(after.reminderReference.status, "delivered");
  assert.deepEqual(after.reminderHistory, [before.reminderReference]);
  assert.equal(after.reminderReference.source, "assistant-report-after-native-cron-tool");
  const view = (await s.call("read", { section: "reminders", taskId: "chore" })).reminders[0];
  assert.equal(view.status, "delivered"); assert.equal(view.schedulerVerified, false);
  assert.equal((await s.call("read", { section: "pending" })).intents.length, 0);
  assert.equal(s.store.peek().outbox.chore.status, "reported_delivered");
});

test("delivery reports require the exact occurrence, a due past run, and no unresolved newer scheduling request", async () => {
  const s = setup(); await s.define(); await s.schedule(); s.now("2026-10-26T12:00:00.000Z");
  const delivery = { status: "delivered", jobId: "native-example", scheduledAt: AT, runAt: "2026-10-25T09:00:00.124Z" };
  for (const [change, code] of [
    [{ jobId: "another-job" }, "SCHEDULE_CONFLICT"], [{ scheduledAt: "2026-10-24T08:00:00.000Z" }, "SCHEDULE_CONFLICT"],
    [{ runAt: "2026-10-25T08:59:59.000Z" }, "INVALID_INPUT"], [{ runAt: "2026-10-27T09:00:00.000Z" }, "INVALID_INPUT"],
    [{ runAt: "2026-10-25T09:00:00" }, "INVALID_INPUT"], [{ runAt: "2026-02-30T09:00:00.000Z" }, "INVALID_INPUT"],
    [{ runAt: undefined }, "INVALID_INPUT"], [{ verified: true }, "INVALID_INPUT"], [{ reportedBy: SETTINGS.allowedSenders[1] }, "INVALID_INPUT"],
  ]) {
    const before = s.store.peek(); await assert.rejects(s.report({ ...delivery, ...change }), { code }); assert.deepEqual(s.store.peek(), before);
  }
  const state = s.store.peek(); state.outbox.chore.status = "pending"; s.store.corrupt(state);
  await assert.rejects(s.report(delivery), { code: "SCHEDULE_CONFLICT" });
});

test("no-reminder reports cannot hide active requests, invented ids, wrong previous ids or stale disable intents", async () => {
  const s = setup(); await s.define();
  await assert.rejects(s.report({ status: "not_required", reason: "no_recorded_job" }), { code: "SCHEDULE_CONFLICT" });
  await s.archive();
  for (const input of [
    { reason: "no_recorded_job", jobId: "invented" }, { reason: "no_recorded_job", scheduledAt: AT },
    { reason: "no_recorded_job", runAt: AT }, { reason: "no_recorded_job", replacementTaskId: "other" },
    { reason: "job_absent" }, { reason: "unknown" },
  ]) await assert.rejects(s.report({ status: "not_required", ...input }), { code: "INVALID_INPUT" });
  await assert.rejects(s.report({ status: "not_required", reason: "job_absent", jobId: "invented" }), { code: "SCHEDULE_CONFLICT" });
  const state = s.store.peek(); state.outbox.chore.taskVersion--; s.store.corrupt(state);
  await assert.rejects(s.report({ status: "not_required", reason: "no_recorded_job" }), { code: "SCHEDULE_CONFLICT" });
});

test("reference reports advance versions, reject concurrent stale reports and replay exact requests without duplicate history", async () => {
  const s = setup(); await s.define();
  const command = { action: "record_reminder", taskId: "chore", expectedVersion: 1, status: "scheduled", jobId: "native-example", scheduledAt: AT };
  const results = await Promise.allSettled([s.call("task", command, "first"), s.call("task", { ...command, jobId: "other-native" }, "second")]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.find(r => r.status === "rejected").reason.code, "VERSION_CONFLICT");
  assert.equal(s.task().version, 2);
  const winner = results[0].status === "fulfilled" ? [command, "first"] : [{ ...command, jobId: "other-native" }, "second"];
  const before = s.store.peek(); assert.equal((await s.call("task", ...winner)).replayed, true); assert.deepEqual(s.store.peek(), before);
  await assert.rejects(s.report({ status: "disabled", jobId: s.task().reminderReference.jobId, expectedVersion: undefined }), { code: "VERSION_CONFLICT" });
});

test("recent reference history is bounded and route-preserving; metadata never touches other household sections", async () => {
  const s = setup(); await s.define(); await s.schedule();
  await s.call("preferences", { key: "keep", value: "Keep this" });
  await s.call("shopping", { action: "put", label: "Milk", quantity: 1, unit: "count" });
  const before = s.store.peek(), route = structuredClone(s.task().reminderReference.delivery);
  for (let i = 0; i < REMINDER_HISTORY_LIMIT + 2; i++) await s.schedule({ jobId: `native-${i}` });
  assert.equal(s.task().reminderHistory.length, REMINDER_HISTORY_LIMIT);
  assert.equal(s.task().reminderHistory.at(-1).jobId, `native-${REMINDER_HISTORY_LIMIT}`);
  assert.deepEqual(s.task().reminderReference.delivery, route);
  assert.deepEqual(s.store.peek().shopping, before.shopping); assert.deepEqual(s.store.peek().preferences, before.preferences);
  assert.equal(s.task().lastCompleted, null); assert.equal(s.task().nextDueDate, "2026-10-25");
  const invalid = s.store.peek(); invalid.tasks.chore.reminderHistory.push({}); s.store.corrupt(invalid);
  await assert.rejects(s.call("read", { section: "reminders" }), { code: "STATE_INVALID" });
});

test("legacy records load without migration, and stale references/read views never claim live verification or mutate storage", async () => {
  const s = setup(); await s.define(); await s.schedule();
  const legacy = s.store.peek(); delete legacy.tasks.chore.reminderHistory; delete legacy.tasks.chore.reminderReference.reportedBy;
  delete legacy.outbox.chore; legacy.tasks.chore.nextDueDate = "2026-10-26"; s.store.corrupt(legacy);
  const commits = s.store.stats.commits, before = s.store.peek();
  const view = await s.call("read", { section: "reminders" });
  assert.equal(view.reminders[0].status, "stale_reference"); assert.equal(view.schedulerVerified, false);
  assert.deepEqual(s.store.peek(), before); assert.equal(s.store.stats.commits, commits);
  view.reminders[0].reference.status = "disabled"; assert.deepEqual(s.store.peek(), before);
});

test("new report statuses use existing owner authority, reject revocation and accept no extra executable surface", async () => {
  const store = memoryStore(), config = hostConfig(); let registration;
  registerHousehold({ id: "openclaw-household", pluginConfig: SETTINGS,
    runtime: { version: "2026.12.3", state: { openKeyedStore: () => store } },
    registerTool(factory, options) { registration = { factory, options }; },
    registerService() { assert.fail("No worker"); }, registerHttpRoute() { assert.fail("No HTTP"); },
  });
  const context = hostContext(config), tools = registration.factory.create(context);
  const task = tools.find(t => t.name === "household_task");
  await task.execute("define", { action: "define", taskId: "chore", label: "Example", recurrence: "once", reminderRequested: true });
  await task.execute("archive", { action: "archive", taskId: "chore", expectedVersion: 1 });
  const command = { action: "record_reminder", taskId: "chore", expectedVersion: 2, status: "not_required", reason: "no_recorded_job" };
  const nonowner = registration.factory.create({ ...context, senderIsOwner: false }).find(t => t.name === "household_task");
  await assert.rejects(nonowner.execute("no-owner", command), { code: "NOT_AUTHORIZED" });
  const originalObserve = store.observe;
  store.observe = async (...args) => { const value = await originalObserve(...args); config.commands.ownerAllowFrom = []; return value; };
  const before = store.peek(); await assert.rejects(task.execute("revoked", command), { code: "NOT_AUTHORIZED" });
  assert.deepEqual(store.peek(), before);
  assert(TOOL_SCHEMAS.household_task.properties.status.enum.includes("not_required"));
  assert.equal(registration.options.names.length, 7);
});

test("reporting delivery suppresses repeat scheduled reads without changing completion or giving the reader write access", async () => {
  const s = setup(); await s.define(); await s.schedule(); s.now("2026-10-26T12:00:00.000Z");
  const state = s.store.peek(); state.operatingMode = "storage"; s.store.corrupt(state);
  const config = hostConfig(); config.plugins.entries["openclaw-household"].enabled = true;
  const context = { ...hostContext(config), sessionKey: "agent:main:cron:native-example" };
  const reader = createReminderReader({ id: "openclaw-household" }, s.store, SETTINGS, () => new Date("2026-10-26T12:00:00.000Z"));
  assert.equal((await reader({ taskId: "chore" }, context)).reminderText, "Time for: Example chore.");
  await s.report({ status: "delivered", jobId: "native-example", scheduledAt: AT, runAt: "2026-10-25T09:00:00.124Z" });
  const before = s.store.peek(), commits = s.store.stats.commits;
  assert.equal((await reader({ taskId: "chore" }, context)).reminderText, "NO_REPLY");
  assert.deepEqual(s.store.peek(), before); assert.equal(s.store.stats.commits, commits);
  assert.equal(s.task().lastCompleted, null);
});
