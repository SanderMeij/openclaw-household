import test from "node:test";
import assert from "node:assert/strict";
import { createHouseholdService } from "../src/service.js";
import { registerHousehold, TOOL_SCHEMAS } from "../src/adapter.js";
import { SETTINGS, memoryStore, authority, hostContext, hostConfig } from "./helpers.js";

function setup() {
  const store = memoryStore(), actor = authority();
  const service = createHouseholdService(store, SETTINGS, () => new Date("2026-10-19T12:00:00.000Z"));
  let index = 0;
  const call = (input, callId = `opt-in-${++index}`) => service.execute("task", input, actor, callId);
  const task = () => store.peek().tasks.chore;
  return { store, actor, call, task,
    define: (extra = {}) => call({ action: "define", taskId: "chore", label: "Example chore", recurrence: "once", dueDate: "2026-10-25", ...extra }),
    edit: (extra = {}) => call({ action: "define", taskId: "chore", label: "Edited chore", recurrence: task().recurrence,
      ...(task().recurrence === "recurring" ? { intervalDays: task().intervalDays } : {}), expectedVersion: task().version, ...extra }),
    move: (extra = {}, callId) => call({ action: "reschedule", taskId: "chore", dueDate: "2026-10-26", expectedVersion: task().version, ...extra }, callId),
    complete: () => call({ action: "complete", taskId: "chore", completedDate: "2026-10-19", expectedVersion: task().version }),
    archive: () => call({ action: "archive", taskId: "chore", expectedVersion: task().version }),
    schedule: () => call({ action: "record_reminder", taskId: "chore", expectedVersion: task().version,
      status: "scheduled", jobId: "native-opt-in-job", scheduledAt: "2026-10-25T09:00:00.000Z" }),
    read: section => service.execute("read", { section }, actor, `read-${++index}`),
  };
}

test("a dated task with an explicit clock time stays task-only through edits and archival", async () => {
  const s = setup(); const defined = await s.define({ reminderTime: "18:30" });
  assert.equal(defined.scheduling.status, "not_requested");
  await s.edit(); await s.move(); await s.archive();
  assert.deepEqual(s.store.peek().outbox, {});
  assert.equal(s.task().reminderTime, "18:30");
  assert.equal(s.task().lastCompleted, null);
  assert.equal((await s.read("pending")).intents.length, 0);
});

test("one-off and recurring task-only completions do not request notifications", async () => {
  for (const extra of [{}, { recurrence: "recurring", intervalDays: 7 }]) {
    const s = setup(); await s.define(extra); const done = await s.complete();
    assert.equal(done.task.lastCompleted.date, "2026-10-19");
    assert.equal(done.task.nextDueDate, extra.recurrence ? "2026-10-26" : null);
    assert.equal(done.scheduling.status, "not_requested");
    assert.deepEqual(s.store.peek().outbox, {});
  }
});

test("an explicit request creates durable unfinished reminder work with the configured route", async () => {
  const s = setup(); const result = await s.define({ reminderRequested: true, reminderTime: "18:30" });
  const intent = s.store.peek().outbox.chore;
  assert.equal(s.task().reminderRequested, true);
  assert.equal(result.scheduling.status, "pending"); assert.equal(result.scheduling.reminderScheduled, false);
  assert.equal(intent.kind, "upsert_reminder"); assert.equal(intent.taskVersion, s.task().version);
  assert.deepEqual(intent.schedule, { date: "2026-10-25", localTime: "18:30", timezone: SETTINGS.timezone });
  assert.deepEqual(intent.delivery, { channel: "whatsapp", accountId: SETTINGS.whatsappAccountId, to: SETTINGS.sharedGroupId });
  assert.equal(intent.requestedBy, s.actor.sender);
  await s.edit(); await s.move();
  assert.equal(s.store.peek().outbox.chore.schedule.date, "2026-10-26");
  assert.equal(s.store.peek().outbox.chore.taskVersion, s.task().version);
  await s.complete();
  assert.equal(s.store.peek().outbox.chore.kind, "disable_reminder");
});

test("explicit recurring requests retain next-occurrence work before any job was recorded", async () => {
  const s = setup(); await s.define({ recurrence: "recurring", intervalDays: 7, reminderRequested: true });
  await s.complete();
  assert.equal(s.store.peek().outbox.chore.kind, "upsert_reminder");
  assert.equal(s.store.peek().outbox.chore.schedule.date, "2026-10-26");
  await s.archive(); assert.equal(s.store.peek().outbox.chore.kind, "disable_reminder");
});

test("an explicit request without a date waits for a real task date, not an invented schedule", async () => {
  const s = setup(); await s.define({ dueDate: undefined, recurrence: "recurring", intervalDays: 7, reminderRequested: true });
  assert.deepEqual(s.store.peek().outbox, {});
  await s.complete(); assert.equal(s.store.peek().outbox.chore.schedule.date, "2026-10-26");
});

test("opting in on an unchanged date is a real versioned change and exact replay is harmless", async () => {
  const s = setup(); await s.define();
  const command = { action: "reschedule", taskId: "chore", dueDate: "2026-10-25", expectedVersion: 1, reminderRequested: true };
  const result = await s.call(command, "explicit-opt-in");
  assert.equal(result.changed, true); assert.equal(result.task.version, 2);
  const before = s.store.peek();
  assert.equal((await s.call(command, "explicit-opt-in")).replayed, true);
  assert.deepEqual(s.store.peek(), before);
  const noop = await s.move({ dueDate: "2026-10-25", reminderRequested: true });
  assert.equal(noop.changed, false);
  assert.deepEqual(s.store.peek().outbox, before.outbox);
});

test("define can explicitly opt an existing task in without changing its due date", async () => {
  const s = setup(); await s.define();
  const result = await s.edit({ label: "Example chore", reminderRequested: true });
  assert.equal(result.changed, true); assert.equal(result.task.nextDueDate, "2026-10-25");
  assert.equal(s.store.peek().outbox.chore.kind, "upsert_reminder");
});

test("legacy recorded reminders keep update/cancellation tracking without an opt-in migration", async () => {
  for (const action of ["edit", "move", "complete", "archive"]) {
    const s = setup(); await s.define(); await s.schedule();
    const legacy = s.store.peek(); delete legacy.tasks.chore.reminderRequested; delete legacy.outbox.chore;
    s.store.corrupt(legacy);
    const before = s.store.peek(), commits = s.store.stats.commits;
    await s.read("tasks"); assert.deepEqual(s.store.peek(), before); assert.equal(s.store.stats.commits, commits);
    await s[action]();
    assert.equal(s.store.peek().outbox.chore.kind, ["complete", "archive"].includes(action) ? "disable_reminder" : "upsert_reminder");
    assert.deepEqual(s.task().reminderReference, before.tasks.chore.reminderReference);
    assert.equal(s.task().reminderRequested, undefined);
  }
});

test("a legacy reported delivery still preserves requested recurring reminder work", async () => {
  const s = setup(); await s.define({ recurrence: "recurring", intervalDays: 7 }); await s.schedule();
  const state = s.store.peek(); delete state.tasks.chore.reminderRequested;
  state.tasks.chore.reminderReference.status = "delivered"; s.store.corrupt(state);
  await s.complete(); assert.equal(s.store.peek().outbox.chore.kind, "upsert_reminder");
});

test("old auto-generated upserts remain reviewable but do not opt a task into future notifications", async () => {
  const s = setup(); await s.define({ reminderRequested: true });
  const legacy = s.store.peek(); delete legacy.tasks.chore.reminderRequested; s.store.corrupt(legacy);
  const intent = structuredClone(legacy.outbox.chore);
  const before = s.store.peek(); await s.read("pending"); assert.deepEqual(s.store.peek(), before);
  await s.edit(); await s.move();
  assert.equal(s.task().reminderRequested, undefined);
  assert.deepEqual(s.store.peek().outbox.chore, intent);
  assert.equal((await s.read("pending")).intents.length, 1);
  // Retirement must still track uncertain old scheduler work, not discard it.
  await s.archive(); assert.equal(s.store.peek().outbox.chore.kind, "disable_reminder");
});

test("an unresolved legacy cancellation is retained even without a recorded job or opt-in flag", async () => {
  const s = setup(); await s.define({ reminderRequested: true }); await s.archive();
  const legacy = s.store.peek(); delete legacy.tasks.chore.reminderRequested; s.store.corrupt(legacy);
  const before = s.store.peek(); await s.read("pending"); assert.deepEqual(s.store.peek(), before);
  assert.equal((await s.read("pending")).intents[0].kind, "disable_reminder");
});

test("recorded disablement stops automatic re-creation on later task changes", async () => {
  const s = setup(); await s.define({ reminderRequested: true }); await s.schedule();
  await s.call({ action: "record_reminder", taskId: "chore", expectedVersion: s.task().version,
    status: "disabled", jobId: "native-opt-in-job" });
  assert.equal(s.task().reminderRequested, false);
  const intent = structuredClone(s.store.peek().outbox.chore);
  await s.move(); await s.edit();
  assert.deepEqual(s.store.peek().outbox.chore, intent);
  await s.move({ reminderRequested: true });
  assert.equal(s.store.peek().outbox.chore.status, "pending");
});

test("dependency proposals do not opt task-only children in, but keep requested reminders tracked", async () => {
  for (const requested of [false, true]) {
    const s = setup(); await s.define({ recurrence: "recurring", intervalDays: 7 });
    await s.define({ taskId: "child", ...(requested ? { reminderRequested: true } : {}),
      dependency: { taskId: "chore", minDays: 2, preferredDays: 3, maxDays: 4 } });
    await s.complete();
    const child = s.store.peek().tasks.child;
    assert.equal(child.nextDueDate, "2026-10-25"); assert.equal(child.lastCompleted, null);
    assert.equal(child.dependencyReview.status, "needs_confirmation");
    assert.equal(s.store.peek().outbox.chore, undefined);
    if (requested) assert.equal(s.store.peek().outbox.child.taskVersion, child.version);
    else assert.equal(s.store.peek().outbox.child, undefined);
  }
});

test("invalid reminder flags and flags on unrelated actions cannot mutate records", async () => {
  const s = setup(); await s.define(); const before = s.store.peek();
  for (const reminderRequested of [false, null, "true", 1, {}]) {
    await assert.rejects(s.edit({ reminderRequested }), { code: "INVALID_INPUT" });
    await assert.rejects(s.move({ reminderRequested }), { code: "INVALID_INPUT" });
  }
  await assert.rejects(s.call({ action: "archive", taskId: "chore", expectedVersion: 1, reminderRequested: true }), { code: "INVALID_INPUT" });
  assert.deepEqual(s.store.peek(), before);
  const invalid = s.store.peek(); invalid.tasks.chore.reminderRequested = "true"; s.store.corrupt(invalid);
  await assert.rejects(s.read("tasks"), { code: "STATE_INVALID" });
});

test("a concurrent task edit prevents stale opt-in from overwriting its current version", async () => {
  const s = setup(); await s.define(); const compare = s.store.compareAndApply; let raced = false;
  s.store.compareAndApply = async (...args) => {
    if (!raced) { raced = true; await s.edit(); }
    return compare(...args);
  };
  await assert.rejects(s.move({ reminderRequested: true }), { code: "VERSION_CONFLICT" });
  assert.equal(s.task().label, "Edited chore"); assert.equal(s.task().reminderRequested, undefined);
  assert.deepEqual(s.store.peek().outbox, {});
});

test("registered tool explains opt-in and preserves owner checks without any scheduler surface", async () => {
  const store = memoryStore(), config = hostConfig(); let registration;
  registerHousehold({ id: "openclaw-household", pluginConfig: SETTINGS,
    runtime: { version: "2026.12.3", state: { openKeyedStore: () => store } },
    registerTool(factory) { registration = factory; },
    registerService() { assert.fail("No worker"); }, registerHttpRoute() { assert.fail("No HTTP"); },
  });
  const context = hostContext(config), task = registration.create(context).find(t => t.name === "household_task");
  assert.match(task.description, /due dates\/intervals are NOT notification requests/u);
  assert.deepEqual(TOOL_SCHEMAS.household_task.properties.reminderRequested.enum, [true]);
  const input = { action: "define", taskId: "chore", label: "Example", recurrence: "once", dueDate: "2099-10-30", reminderRequested: true };
  const nonowner = registration.create({ ...context, senderIsOwner: false }).find(t => t.name === "household_task");
  await assert.rejects(nonowner.execute("not-owner", input), { code: "NOT_AUTHORIZED" });
  assert.equal(store.stats.observes, 0);
  const { reminderRequested: _request, ...taskOnly } = input;
  await task.execute("owner-task-only", taskOnly);
  assert.deepEqual(store.peek().outbox, {});
  const before = store.peek(), observe = store.observe;
  store.observe = async (...args) => { const value = await observe(...args); config.commands.ownerAllowFrom = []; return value; };
  await assert.rejects(task.execute("revoked-opt-in", { ...input, dueDate: undefined, expectedVersion: 1 }), { code: "NOT_AUTHORIZED" });
  assert.deepEqual(store.peek(), before);
});
