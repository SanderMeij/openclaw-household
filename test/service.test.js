import test from "node:test";
import assert from "node:assert/strict";
import { createHouseholdService } from "../src/service.js";
import { addDays, localDate } from "../src/validation.js";
import { itemId } from "../src/domain.js";
import { SETTINGS, memoryStore, authority } from "./helpers.js";

const NOW = () => new Date("2026-10-17T12:00:00.000Z");
function setup(store = memoryStore()) {
  const service = createHouseholdService(store, SETTINGS, NOW);
  const actor = authority();
  let next = 0;
  return { store, service, actor, call: (kind, input, id = `call-${++next}`, as = actor) => service.execute(kind, input, as, id) };
}

test("reading an uninitialized household does not create state", async () => {
  const s = setup();
  const view = await s.call("read", {});
  assert.equal(view.activeTasks, 0);
  assert.equal(s.store.stats.observes, 0);
  assert.equal(s.store.stats.commits, 0);
});

test("completion of an opted-in recurring task persists date, reporter, due date and pending intent together", async () => {
  const s = setup();
  await s.call("task", { action: "define", taskId: "vacuum", label: "Stofzuigen", intervalDays: 7, reminderRequested: true });
  const result = await s.call("task", { action: "complete", taskId: "vacuum", completedDate: "2026-10-16" });
  const state = s.store.peek();
  assert.equal(state.tasks.vacuum.lastCompleted.date, "2026-10-16");
  assert.equal(state.tasks.vacuum.lastCompleted.reportedBy, SETTINGS.allowedSenders[0]);
  assert.equal(state.tasks.vacuum.nextDueDate, "2026-10-23");
  assert.equal(state.outbox.vacuum.schedule.date, "2026-10-23");
  assert.equal(state.outbox.vacuum.delivery.to, SETTINGS.sharedGroupId);
  assert.equal(result.scheduling.reminderScheduled, false);
  assert.equal(result.scheduling.status, "pending");
});

test("a versioned completion call accepts expectedVersion and saves 18 October with a 25 October due date", async () => {
  const store = memoryStore();
  const service = createHouseholdService(store, SETTINGS, () => new Date("2026-10-18T09:18:00.000Z"));
  const actor = authority();
  await service.execute("task", { action: "define", taskId: "toilet-beneden", label: "Toilet beneden schoonmaken", intervalDays: 7 }, actor, "define-toilet");
  const result = await service.execute("task", { action: "complete", taskId: "toilet-beneden", completedDate: "2026-10-18", expectedVersion: 1 }, actor, "complete-toilet");
  assert.equal(result.changed, true);
  assert.equal(result.task.lastCompleted.date, "2026-10-18");
  assert.equal(result.task.lastCompleted.reportedBy, actor.sender);
  assert.equal(result.task.nextDueDate, "2026-10-25");
  assert.equal(result.task.version, 2);
  assert.equal(store.peek().outbox["toilet-beneden"], undefined);
  assert.equal(result.scheduling.status, "not_requested");
  assert.equal(result.scheduling.reminderScheduled, false);
});

test("a stale optional completion version rejects a new change without modifying the task or scheduling intent", async () => {
  const s = setup();
  await s.call("task", { action: "define", taskId: "vacuum", label: "Stofzuigen", intervalDays: 7 });
  await s.call("task", { action: "complete", taskId: "vacuum", completedDate: "2026-10-16" });
  const before = s.store.peek();
  const commits = s.store.stats.commits;
  await assert.rejects(s.call("task", { action: "complete", taskId: "vacuum", completedDate: "2026-10-17", expectedVersion: 1 }), { code: "VERSION_CONFLICT" });
  assert.deepEqual(s.store.peek(), before);
  assert.equal(s.store.stats.commits, commits);
});

test("repeated completion with its original version is a harmless no-op, not another completion or reminder", async () => {
  const s = setup();
  await s.call("task", { action: "define", taskId: "vacuum", label: "Stofzuigen", intervalDays: 7 });
  const input = { action: "complete", taskId: "vacuum", completedDate: "2026-10-16", expectedVersion: 1 };
  const first = await s.call("task", input, "versioned-completion");
  const before = s.store.peek();
  const replay = await s.call("task", input, "versioned-completion");
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.deepEqual(s.store.peek(), before);
  const duplicate = await s.call("task", input, "same-date-new-call");
  assert.equal(duplicate.changed, false);
  assert.deepEqual(s.store.peek().tasks, before.tasks);
  assert.deepEqual(s.store.peek().outbox, before.outbox);
});

test("completion still rejects undeclared authority fields when expectedVersion is present", async () => {
  const s = setup();
  await s.call("task", { action: "define", taskId: "vacuum", label: "Stofzuigen", intervalDays: 7 });
  const before = s.store.peek();
  await assert.rejects(s.call("task", { action: "complete", taskId: "vacuum", completedDate: "2026-10-16", expectedVersion: 1, actor: SETTINGS.allowedSenders[1] }), { code: "INVALID_INPUT" });
  assert.deepEqual(s.store.peek(), before);
});

test("unknown completion is not inferred; duplicate completion does not reset a task", async () => {
  const s = setup();
  const defined = await s.call("task", { action: "define", taskId: "mop", label: "Dweilen", intervalDays: 7 });
  assert.equal(defined.task.lastCompleted, null);
  assert.equal(defined.task.nextDueDate, null);
  assert.equal(s.store.peek().outbox.mop, undefined);
  const first = await s.call("task", { action: "complete", taskId: "mop", completedDate: "2026-10-16" });
  const second = await s.call("task", { action: "complete", taskId: "mop", completedDate: "2026-10-16" });
  assert.equal(second.changed, false);
  assert.equal(second.task.version, first.task.version);
  assert.equal(s.store.peek().outbox.mop, undefined);
  assert.equal(first.scheduling.status, "not_requested");
  await assert.rejects(s.call("task", { action: "complete", taskId: "mop", completedDate: "2026-10-15" }), { code: "STALE_COMPLETION" });
  await assert.rejects(s.call("task", { action: "complete", taskId: "mop", completedDate: "2026-10-18" }), { code: "INVALID_INPUT" });
});

test("calendar days cross DST, leap days and Amsterdam midnight correctly", () => {
  assert.equal(addDays("2026-10-23", 7), "2026-10-30");
  assert.equal(addDays("2026-03-27", 7), "2026-04-03");
  assert.equal(addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(addDays("2028-02-28", 2), "2028-03-01");
  assert.equal(localDate(new Date("2026-10-16T22:30:00Z"), SETTINGS.timezone), "2026-10-17");
});

test("interval changes require current version and recompute from completion", async () => {
  const s = setup();
  await s.call("task", { action: "define", taskId: "sheets", label: "Bed", intervalDays: 7, reminderRequested: true });
  const completed = await s.call("task", { action: "complete", taskId: "sheets", completedDate: "2026-10-16" });
  await assert.rejects(s.call("task", { action: "define", taskId: "sheets", label: "Bed", intervalDays: 14, expectedVersion: 1 }), { code: "VERSION_CONFLICT" });
  const changed = await s.call("task", { action: "define", taskId: "sheets", label: "Bed", intervalDays: 14, expectedVersion: completed.task.version });
  assert.equal(changed.task.nextDueDate, "2026-10-30");
  const archived = await s.call("task", { action: "archive", taskId: "sheets", expectedVersion: changed.task.version });
  assert.equal(archived.task.lastCompleted.date, "2026-10-16");
  assert.equal(s.store.peek().outbox.sheets.kind, "disable_reminder");
  await assert.rejects(s.call("task", { action: "complete", taskId: "sheets", completedDate: "2026-10-17" }), { code: "TASK_ARCHIVED" });
});

test("dependency offsets are proposals; no silent postponement or inferred mopping completion", async () => {
  const s = setup();
  await s.call("task", { action: "define", taskId: "vacuum", label: "Stofzuigen", intervalDays: 7 });
  await s.call("task", { action: "define", taskId: "mop", label: "Dweilen", intervalDays: 7, dueDate: "2026-10-19", dependency: { taskId: "vacuum", minDays: 2, preferredDays: 3, maxDays: 4 } });
  await s.call("task", { action: "complete", taskId: "vacuum", completedDate: "2026-10-17" });
  const mop = s.store.peek().tasks.mop;
  assert.equal(mop.lastCompleted, null);
  assert.equal(mop.nextDueDate, "2026-10-19");
  assert.equal(mop.dependencyReview.preferredDate, "2026-10-20");
  assert.equal(mop.dependencyReview.status, "needs_confirmation");
  await assert.rejects(s.call("task", { action: "archive", taskId: "vacuum", expectedVersion: s.store.peek().tasks.vacuum.version }), { code: "DEPENDENTS_EXIST" });
  const vacuum = s.store.peek().tasks.vacuum;
  await assert.rejects(s.call("task", { action: "define", taskId: "vacuum", label: "Stofzuigen", intervalDays: 7, expectedVersion: vacuum.version, dependency: { taskId: "mop", minDays: 1, preferredDays: 1, maxDays: 1 } }), /cycle/u);
});

test("same tool call is replayed, changed payload under same call id is rejected", async () => {
  const s = setup();
  const input = { action: "put", label: "Melk", quantity: 2, unit: "count" };
  const first = await s.call("shopping", input, "same-call");
  const commits = s.store.stats.commits;
  const replay = await s.call("shopping", input, "same-call");
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.equal(s.store.stats.commits, commits);
  await assert.rejects(s.call("shopping", { ...input, quantity: 3 }, "same-call"), { code: "REQUEST_ID_REUSED" });
});

test("concurrent changes from both members do not lose shopping entries", async () => {
  const s = setup();
  const second = authority(SETTINGS.allowedSenders[1]);
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => s.call("shopping", {
    action: "put", label: `Item ${i}`, quantity: 1, unit: "count",
  }, `concurrent-${i}`, i % 2 ? second : s.actor)));
  for (const result of results) assert.equal(result.status, "fulfilled", String(result.reason));
  assert.equal(Object.keys(s.store.peek().shopping.items).length, 20);
});

test("same-item concurrent edits report a version conflict instead of silently replacing quantities", async () => {
  const s = setup();
  await s.call("shopping", { action: "put", label: "Melk", quantity: 1, unit: "count" });
  const input = { action: "put", label: "melk", unit: "count", expectedVersion: 1 };
  const results = await Promise.allSettled([
    s.call("shopping", { ...input, quantity: 2 }),
    s.call("shopping", { ...input, quantity: 3 }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.code, "VERSION_CONFLICT");
  assert.equal(Object.keys(s.store.peek().shopping.items).length, 1);
});

test("buying preserves weekly staples and does not invent pantry stock", async () => {
  const s = setup();
  const staple = await s.call("shopping", { action: "set_staple", label: "Volle kwark", quantity: 2500, unit: "g" });
  const id = staple.entry.id;
  await s.call("shopping", { action: "buy", itemId: id, expectedVersion: 1 });
  assert.equal(s.store.peek().shopping.staples[id].quantity, 2500);
  assert.equal(s.store.peek().shopping.staples[id].stock, null);
  const first = await s.call("shopping", { action: "replenish", periodStart: "2026-10-17" });
  const version = s.store.peek().shopping.items[id].version;
  const replay = await s.call("shopping", { action: "replenish", periodStart: "2026-10-17" });
  assert.equal(first.replenished.length, 1);
  assert.equal(replay.changed, false);
  assert.equal(s.store.peek().shopping.items[id].version, version);
  await assert.rejects(s.call("shopping", { action: "replenish", periodStart: "2026-10-18" }), { code: "PERIOD_OVERLAP" });
});

test("weekly replenishment preserves unfinished extras and does not add duplicates", async () => {
  const s = setup();
  await s.call("shopping", { action: "set_staple", label: "Kwark", quantity: 2500, unit: "g" });
  await s.call("shopping", { action: "put", label: "Kwark", quantity: 3500, unit: "g", expectedVersion: 1 });
  await s.call("shopping", { action: "put", label: "Brood", quantity: 2, unit: "count" });
  await s.call("shopping", { action: "replenish", periodStart: "2026-10-17" });
  await s.call("shopping", { action: "replenish", periodStart: "2026-10-24" });
  const items = s.store.peek().shopping.items;
  assert.equal(items[itemId("Kwark", "g")].quantity, 3500);
  assert.equal(items[itemId("Brood", "count")].quantity, 2);
  assert.equal(Object.keys(items).length, 2);
});

test("final plan does not guess stock or early-expiring consumption", async () => {
  const s = setup();
  const created = await s.call("shopping", { action: "set_staple", label: "Kwark", quantity: 2500, unit: "g" });
  const plan = () => s.call("shopping", { action: "plan", periodStart: "2026-10-17" });
  assert.equal((await plan()).staples[0].suggestedPurchase, null);
  let changed = await s.call("shopping", { action: "set_stock", itemId: created.entry.id, expectedVersion: 1, lots: [{ quantity: 1000, expiresOn: "2026-10-18" }] });
  assert.equal((await plan()).staples[0].reason, "expiry_requires_consumption_plan");
  changed = await s.call("shopping", { action: "set_stock", itemId: created.entry.id, expectedVersion: changed.entry.version, lots: [{ quantity: 1000, expiresOn: "2026-10-30" }] });
  assert.equal((await plan()).staples[0].suggestedPurchase, 1500);
  await s.call("shopping", { action: "set_stock", itemId: created.entry.id, expectedVersion: changed.entry.version, lots: [] });
  assert.equal((await plan()).staples[0].suggestedPurchase, 2500);
});

test("stale stock observations and future planning periods require another stock check", async () => {
  const store = memoryStore();
  let now = new Date("2026-10-17T12:00:00Z");
  const service = createHouseholdService(store, SETTINGS, () => now);
  const actor = authority();
  const execute = (input, id) => service.execute("shopping", input, actor, id);
  const staple = await execute({ action: "set_staple", label: "Kwark", quantity: 2500, unit: "g" }, "staple");
  await execute({ action: "set_stock", itemId: staple.entry.id, expectedVersion: 1, lots: [{ quantity: 1000, expiresOn: "2026-11-01" }] }, "stock");
  const future = await execute({ action: "plan", periodStart: "2026-10-24" }, "future");
  assert.equal(future.staples[0].reason, "planning_period_needs_fresh_stock_check");
  now = new Date("2026-10-18T12:00:00Z");
  const stale = await execute({ action: "plan", periodStart: "2026-10-18" }, "stale");
  assert.equal(stale.staples[0].reason, "stock_observation_stale");
  assert.equal(stale.staples[0].suggestedPurchase, null);
});

test("capacity failures preserve existing task data without eviction", async () => {
  const s = setup();
  await s.call("task", { action: "define", taskId: "seed", label: "Seed", intervalDays: 7 });
  const state = s.store.peek();
  const template = state.tasks.seed;
  state.tasks = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`chore-${i}`, { ...template, id: `chore-${i}` }]));
  s.store.corrupt(state);
  const commits = s.store.stats.commits;
  await assert.rejects(s.call("task", { action: "define", taskId: "overflow", label: "Extra", intervalDays: 7 }), { code: "CAPACITY" });
  assert.equal(s.store.stats.commits, commits);
  assert.equal(Object.keys(s.store.peek().tasks).length, 200);
});

test("invalid dates, prototype keys, extra authority fields and fractional base units do not mutate state", async () => {
  const s = setup();
  for (const input of [
    { action: "define", taskId: "constructor", label: "Bad", intervalDays: 7 },
    { action: "define", taskId: "good", label: "Bad", intervalDays: 0 },
    { action: "define", taskId: "good", label: "Bad", intervalDays: 7, dueDate: "2026-02-30" },
    { action: "complete", taskId: "good", completedDate: "2026-10-17", actor: "+15551230001" },
  ]) await assert.rejects(s.call("task", input));
  await assert.rejects(s.call("shopping", { action: "put", label: "Milk", quantity: 0.5, unit: "g" }));
  assert.equal(s.store.stats.commits, 0);
});

test("storage errors are not retried; corrupt saved state is not replaced with an empty household", async () => {
  const s = setup();
  let attempts = 0;
  s.store.compareAndApply = async () => { attempts++; throw new Error("unknown commit outcome"); };
  await assert.rejects(s.call("shopping", { action: "put", label: "Milk", quantity: 1, unit: "count" }), /unknown commit outcome/u);
  assert.equal(attempts, 1);
  const corrupt = setup();
  corrupt.store.corrupt({ schemaVersion: 99 });
  await assert.rejects(corrupt.call("read", {}), { code: "STATE_INVALID" });
  assert.equal(corrupt.store.stats.commits, 0);
});

test("revoked authority stops access before storage work", async () => {
  const s = setup();
  s.actor.revoke();
  await assert.rejects(s.call("read", {}), /revoked/u);
  await assert.rejects(s.call("shopping", { action: "put", label: "Milk", quantity: 1, unit: "count" }), /revoked/u);
  assert.equal(s.store.stats.reads + s.store.stats.observes + s.store.stats.commits, 0);
});
