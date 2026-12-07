// Deliberately isolated child process; stopping it cannot affect the Gateway.
import assert from "node:assert/strict";
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHouseholdService } from "../src/service.js";
import { createKitchenService } from "../src/kitchen-service.js";
import { RECIPE, PANTRY, PRESENT } from "./kitchen-helpers.js";
import { SETTINGS, authority } from "./helpers.js";

const [phase, stateRoot] = process.argv.slice(2);
assert(["write", "reopen"].includes(phase));
assert(stateRoot.startsWith(process.env.HOUSEHOLD_TEST_ROOT + "/"));
mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
process.env.OPENCLAW_STATE_DIR = stateRoot;
process.env.OPENCLAW_HOME = join(stateRoot, "home");
process.env.OPENCLAW_CONFIG_PATH = join(stateRoot, "absent-config.json");
process.env.HOME = join(stateRoot, "home");
assert.equal(JSON.parse(readFileSync(join(process.env.OPENCLAW_PACKAGE_ROOT, "package.json"), "utf8")).version, "2026.12.3");
const { createPluginStateKeyedStore } = await import(pathToFileURL(join(
  process.env.OPENCLAW_PACKAGE_ROOT, "dist/plugin-sdk/plugin-state-store-runtime.js",
)));
const options = { namespace: "household-records", retention: "retained", env: { ...process.env } };
const store = createPluginStateKeyedStore("openclaw-household", options, () => {});
const service = createHouseholdService(store, SETTINGS, () => new Date("2026-10-17T12:00:00Z"));
const kitchen = createKitchenService(store, SETTINGS, () => new Date("2026-10-26T12:00:00Z"));
const first = authority();
const second = authority(SETTINGS.allowedSenders[1]);
let index = 0;
const execute = (kind, input, actor = first, callId = `fixture-${++index}`) => service.execute(kind, input, actor, callId);

if (phase === "write") {
  assert.equal(existsSync(join(stateRoot, "state/openclaw.sqlite")), false);
  await execute("read", {});
  assert.equal((await kitchen.execute("read", {}, first, "kitchen-empty")).recipes, 0);
  assert.equal(existsSync(join(stateRoot, "state/openclaw.sqlite")), false);
  await execute("task", { action: "define", taskId: "vacuum", label: "Vacuum", intervalDays: 7, reminderRequested: true });
  const done = await execute("task", { action: "complete", taskId: "vacuum", completedDate: "2026-10-16", expectedVersion: 1 }, first, "completion");
  const replay = await execute("task", { action: "complete", taskId: "vacuum", completedDate: "2026-10-16", expectedVersion: 1 }, first, "completion");
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, done.revision);
  const regression = createHouseholdService(store, { ...SETTINGS, householdId: "regression-home" }, () => new Date("2026-10-18T09:18:00Z"));
  await regression.execute("task", { action: "define", taskId: "toilet-beneden", label: "Toilet beneden schoonmaken", intervalDays: 7 }, first, "regression-define");
  const exactCall = await regression.execute("task", { action: "complete", taskId: "toilet-beneden", completedDate: "2026-10-18", expectedVersion: 1 }, first, "regression-complete");
  assert.equal(exactCall.task.lastCompleted.date, "2026-10-18");
  assert.equal(exactCall.task.nextDueDate, "2026-10-25");
  assert.equal(exactCall.scheduling.status, "not_requested");
  assert.deepEqual((await store.lookup("household:regression-home")).outbox, {});
  const reminders = createHouseholdService(store, { ...SETTINGS, householdId: "reminder-home" }, () => new Date("2026-10-26T12:00:00Z"));
  await reminders.execute("task", { action: "define", taskId: "done", label: "Example one-off", recurrence: "once", reminderRequested: true }, first, "reminder-define");
  await reminders.execute("task", { action: "complete", taskId: "done", completedDate: "2026-10-26", expectedVersion: 1 }, first, "reminder-complete");
  const report = { action: "record_reminder", taskId: "done", expectedVersion: 2, status: "not_required", reason: "no_recorded_job" };
  const resolved = await reminders.execute("task", report, first, "reminder-resolve");
  assert.equal(resolved.task.version, 3);
  assert.equal((await reminders.execute("task", report, first, "reminder-resolve")).replayed, true);
  assert.equal((await reminders.execute("read", { section: "pending" }, first, "reminder-pending")).intents.length, 0);
  const results = await Promise.allSettled(Array.from({ length: 16 }, (_, i) => execute("shopping", {
    action: "put", label: `Item ${i}`, quantity: 1, unit: "count",
  }, i % 2 ? first : second, `parallel-${i}`)));
  for (const result of results) assert.equal(result.status, "fulfilled", String(result.reason));
  assert.equal(Object.keys((await execute("read", { section: "shopping" })).items).length, 16);
  const householdBefore = await store.lookup(`household:${SETTINGS.householdId}`);
  await kitchen.execute("pantry", PANTRY, first, "kitchen-pantry");
  await kitchen.execute("pantry", { action: "observe", pantryItemId: PANTRY.pantryItemId, expectedVersion: 1, stock: PRESENT }, second, "kitchen-stock");
  const recipe = await kitchen.execute("recipe", RECIPE, first, "kitchen-recipe");
  assert.equal((await kitchen.execute("recipe", RECIPE, first, "kitchen-recipe")).replayed, true);
  assert.equal(recipe.version, 1);
  await Promise.all(Array.from({ length: 8 }, (_, i) => kitchen.execute("pantry", { ...PANTRY, pantryItemId: `parallel-spice-${i}` }, i % 2 ? first : second, `kitchen-parallel-${i}`)));
  assert.deepEqual(await store.lookup(`household:${SETTINGS.householdId}`), householdBefore);
  assert.equal((await createKitchenService(store, { ...SETTINGS, householdId: "other-kitchen" }).execute("read", {}, first, "other-kitchen")).recipes, 0);
  const other = createPluginStateKeyedStore("openclaw-household-other", options);
  assert.equal(await other.lookup(`household:${SETTINGS.householdId}`), undefined);
  assert.equal(await other.lookup(`kitchen:${SETTINGS.householdId}`), undefined);
} else {
  const tasks = await execute("read", { section: "tasks" });
  assert.equal(tasks.tasks[0].lastCompleted.date, "2026-10-16");
  assert.equal(tasks.tasks[0].nextDueDate, "2026-10-23");
  assert.equal(tasks.tasks[0].reminderRequested, true);
  const pending = await execute("read", { section: "pending" });
  assert.equal(pending.intents.length, 1);
  assert.equal(pending.intents[0].schedule.date, "2026-10-23");
  assert.equal(pending.schedulingWorkerEnabled, false);
  assert.equal(Object.keys((await execute("read", { section: "shopping" })).items).length, 16);
  const regression = await store.lookup("household:regression-home");
  assert.equal(regression.tasks["toilet-beneden"].lastCompleted.date, "2026-10-18");
  assert.equal(regression.tasks["toilet-beneden"].nextDueDate, "2026-10-25");
  assert.equal(regression.tasks["toilet-beneden"].version, 2);
  assert.deepEqual(regression.outbox, {});
  assert.equal(regression.tasks["toilet-beneden"].reminderRequested, undefined);
  const reminders = createHouseholdService(store, { ...SETTINGS, householdId: "reminder-home" });
  const reminder = (await reminders.execute("read", { section: "reminders" }, first, "reminder-reopen")).reminders[0];
  assert.equal(reminder.status, "not_required"); assert.equal(reminder.schedulerVerified, false);
  assert.equal(reminder.version, 3); assert.equal(reminder.reference.jobId, null);
  const savedReminder = await store.lookup("household:reminder-home");
  assert.equal(savedReminder.tasks.done.lastCompleted.date, "2026-10-26");
  assert.equal(savedReminder.tasks.done.reminderRequested, false);
  assert.equal(savedReminder.outbox.done.status, "reported_not_required");
  const recipe = (await kitchen.execute("read", { section: "recipes", recipeId: RECIPE.recipeId }, first, "kitchen-reopen")).recipe;
  assert.equal(recipe.ingredients[1].quantityText, "½ tl");
  assert.deepEqual(recipe.steps, RECIPE.steps);
  const pantry = await kitchen.execute("read", { section: "pantry" }, first, "pantry-reopen");
  assert.equal(pantry.total, 9);
  assert.equal(pantry.rows.find((row) => row.id === PANTRY.pantryItemId).stock.reportedBy, second.sender);
}
process.stdout.write(JSON.stringify({ phase, ok: true, stateRoot }) + "\n", () => process.exit(0));
