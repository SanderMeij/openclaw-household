import test from "node:test";
import assert from "node:assert/strict";
import { createHouseholdService } from "../src/service.js";
import { createReminderReader } from "../src/reminder-read.js";
import { SETTINGS, memoryStore, authority, hostContext, hostConfig } from "./helpers.js";
import { parseConfig } from "../src/authorization.js";

async function authoritativeRegistration() {
  const s = await setup();
  const settings = parseConfig({ ...SETTINGS, authoritative: true });
  const config = hostConfig();
  config.plugins.entries["openclaw-household"] = { enabled: true, config: settings };
  const registrations = [];
  const { registerHousehold } = await import("../src/adapter.js");
  registerHousehold({ id: "openclaw-household", pluginConfig: settings,
    runtime: { version: "2026.12.3", state: { openKeyedStore: () => s.store } },
    registerTool(factory, options) { registrations.push({ factory, options }); },
  });
  return { ...s, config, registrations };
}

async function setup() {
  const store = memoryStore();
  let now = new Date("2026-10-17T12:00:00Z");
  const clock = () => now;
  const service = createHouseholdService(store, SETTINGS, clock);
  let next = 0;
  const call = (kind, input) => service.execute(kind, input, authority(), `storage-${++next}`);
  await call("task", { action: "define", taskId: "vacuum", label: "Stofzuigen", intervalDays: 7, dueDate: "2026-10-23" });
  const state = store.peek(); state.operatingMode = "storage"; store.corrupt(state);
  await call("task", { action: "record_reminder", taskId: "vacuum", expectedVersion: 1, jobId: "native-existing-job", status: "scheduled", scheduledAt: "2026-10-23T08:00:00.000Z" });
  const config = hostConfig(); config.plugins.entries["openclaw-household"].enabled = true;
  const context = { ...hostContext(config), sessionKey: "agent:main:cron:native-existing-job" };
  const reader = createReminderReader({ id: "openclaw-household" }, store, SETTINGS, clock);
  return { store, call, reader, context, setNow(date) { now = new Date(date); } };
}

test("a fresh authoritative installation can save its first chore without a legacy cutover", async () => {
  const store = memoryStore();
  const settings = parseConfig({ ...SETTINGS, authoritative: true });
  const service = createHouseholdService(store, settings);
  await service.execute("task", { action: "define", taskId: "first-chore", label: "First chore", intervalDays: 7 }, authority(), "first-write");
  assert.equal(store.peek().operatingMode, "storage");
  assert.equal(store.peek().tasks["first-chore"].label, "First chore");
});

test("native reminder reader is read-only, job-bound and suppresses early or superseded reminders", async () => {
  const s = await setup();
  assert.equal((await s.reader({ taskId: "vacuum" }, s.context)).reminderText, "NO_REPLY");
  s.setNow("2026-10-23T08:00:00.000Z");
  const commits = s.store.stats.commits;
  assert.equal((await s.reader({ taskId: "vacuum" }, s.context)).reminderText, "Time for: Stofzuigen.");
  assert.equal(s.store.stats.commits, commits);
  assert.equal(s.store.peek().tasks.vacuum.lastCompleted, null);
  await assert.rejects(s.reader({ taskId: "vacuum" }, { ...s.context, sessionKey: "agent:main:cron:other-job" }), { code: "NOT_AUTHORIZED" });
  await s.call("task", { action: "complete", taskId: "vacuum", completedDate: "2026-10-23" });
  assert.equal((await s.reader({ taskId: "vacuum" }, s.context)).reminderText, "NO_REPLY");
});

test("native reminder references cannot override current task dates or stale versions", async () => {
  const s = await setup();
  await assert.rejects(s.call("task", { action: "record_reminder", taskId: "vacuum", expectedVersion: 2, jobId: "different-job", status: "scheduled", scheduledAt: "2026-10-24T08:00:00.000Z" }), { code: "SCHEDULE_CONFLICT" });
  await s.call("task", { action: "reschedule", taskId: "vacuum", expectedVersion: 2, dueDate: "2026-10-24" });
  await assert.rejects(s.call("task", { action: "record_reminder", taskId: "vacuum", expectedVersion: 2, jobId: "different-job", status: "scheduled", scheduledAt: "2026-10-24T08:00:00.000Z" }), { code: "VERSION_CONFLICT" });
});

test("scheduled reads fail closed without invocation authority or after group revocation", async () => {
  const s = await setup();
  await assert.rejects(s.reader({ taskId: "vacuum" }, { ...s.context, assertInvocationCurrent: undefined }), { code: "NOT_AUTHORIZED" });
  const config = s.context.getRuntimeConfig(); config.channels.whatsapp.groupAllowFrom = [];
  await assert.rejects(s.reader({ taskId: "vacuum" }, s.context), { code: "NOT_AUTHORIZED" });
});

test("one-offs and preferences persist without inferring completion", async () => {
  const s = await setup();
  await s.call("task", { action: "define", taskId: "shoes", label: "Schoenen naar schoenmaker", recurrence: "once" });
  await s.call("preferences", { key: "routine", value: "Vrijdag thuiswerken" });
  await assert.rejects(s.call("preferences", { key: "routine", value: "Maandag thuiswerken" }), { code: "VERSION_CONFLICT" });
  const done = await s.call("task", { action: "complete", taskId: "shoes", completedDate: "2026-10-17" });
  assert.equal(done.task.nextDueDate, null); assert.equal(done.task.active, false);
  assert.equal(s.store.peek().tasks.vacuum.lastCompleted, null);
  assert.equal(s.store.peek().tasks.shoes.lastCompleted.date, "2026-10-17");
  assert.equal(s.store.peek().preferences.routine.value, "Vrijdag thuiswerken");
});

test("accepted tool writes use only household storage, never workspace exports or view bookkeeping", async () => {
  const { registerHousehold } = await import("../src/adapter.js");
  const base = memoryStore();
  const wrap = (store) => ({
    ...Object.fromEntries(["lookup", "observe", "compareAndApply"].map((name) => [name, (key, ...args) => {
      assert.equal(key, `household:${SETTINGS.householdId}`, "No derived-view metadata access");
      return store[name](key, ...args);
    }])),
    withCurrent(options) { return wrap(store.withCurrent(options)); },
  });
  const config = hostConfig(); const registrations = [];
  // Even a historical input cannot re-enable the removed exporter.
  const settings = { ...SETTINGS, exportViews: true };
  config.plugins.entries["openclaw-household"].config = settings;
  registerHousehold({ id: "openclaw-household", pluginConfig: settings,
    runtime: { version: "2026.12.3", state: { openKeyedStore: () => wrap(base) } },
    registerTool(factory) { registrations.push(factory); },
  });
  const context = hostContext(config);
  Object.defineProperty(context, "workspaceDir", { get() { assert.fail("No workspace access"); } });
  const tools = registrations[0].create(context);
  for (const [name, input] of [
    ["household_task", { action: "define", taskId: "vacuum", label: "Stofzuigen", intervalDays: 7 }],
    ["household_shopping", { action: "put", label: "Appels", quantity: 2, unit: "count" }],
    ["household_preferences", { key: "routine", value: "Vrijdag thuiswerken" }],
  ]) {
    const { details } = await tools.find((tool) => tool.name === name).execute(name, input);
    assert.equal(details.changed, true);
    assert.equal(Object.hasOwn(details, "derivedViews"), false);
  }
  const result = await tools.find((tool) => tool.name === "household_read").execute("read", { section: "preferences" });
  assert.equal(result.details.routine.value, "Vrijdag thuiswerken");
  assert.equal(Object.hasOwn(parseConfig(settings), "exportViews"), false);
});

test("registration has no service, scheduler, HTTP or message surface", async () => {
  const { registerHousehold } = await import("../src/adapter.js");
  const store = memoryStore(); const tools = [];
  registerHousehold({ id: "openclaw-household", pluginConfig: SETTINGS,
    runtime: { version: "2026.12.3", state: { openKeyedStore: () => store } },
    registerTool(factory, options) { tools.push({ factory, options }); },
    registerService() { assert.fail("No background services allowed"); },
    registerHttpRoute() { assert.fail("No HTTP routes allowed"); },
  });
  assert.equal(tools.length, 1); assert.equal(tools[0].factory.contextVersion, 2);
  assert.deepEqual(tools[0].options.names.sort(), ["household_kitchen_read", "household_pantry", "household_preferences", "household_read", "household_recipe", "household_shopping", "household_task"]);
});

test("ranges and recipe measures stay unnormalized until explicitly clarified, without duplicate items", async () => {
  const s = await setup();
  const first = await s.call("shopping", { action: "put", label: "Kipfilets", quantity: null, unit: "unspecified", quantityText: "3–4 stuks; voorraad onbekend" });
  assert.equal(first.entry.quantity, null);
  assert.equal(first.entry.quantityText, "3–4 stuks; voorraad onbekend");
  const clarified = await s.call("shopping", { action: "put", label: "Kipfilets", quantity: 4, unit: "count", expectedVersion: first.entry.version });
  assert.equal(clarified.entry.id, first.entry.id);
  assert.equal(Object.keys(s.store.peek().shopping.items).length, 1);
  assert.equal(clarified.entry.quantityText, undefined);
  await assert.rejects(s.call("shopping", { action: "set_staple", label: "Sauce", quantity: null, unit: "unspecified", quantityText: "2 el" }), { code: "INVALID_INPUT" });
});

test("WhatsApp reminder creators can discover and delegate the reader from both DMs and the group, but cannot execute it there", async () => {
  const s = await authoritativeRegistration();
  const contexts = SETTINGS.allowedSenders.flatMap((sender) => [
    hostContext(s.config, sender),
    { ...hostContext(s.config, sender), sessionKey: `agent:main:whatsapp:group:${SETTINGS.sharedGroupId}`, nativeChannelId: SETTINGS.sharedGroupId },
  ]);
  for (const context of contexts) {
    const visible = s.registrations.flatMap(({ factory }) => {
      const result = factory.create(context);
      return result == null ? [] : Array.isArray(result) ? result : [result];
    });
    const reader = visible.find((tool) => tool.name === "household_reminder_read");
    assert(reader, "Reader must be in the creator's actual callable catalog, not just declared metadata");
    const before = s.store.peek(); const reads = s.store.stats.reads;
    await assert.rejects(reader.execute("not-a-scheduled-turn", { taskId: "vacuum" }), { code: "NOT_AUTHORIZED" });
    assert.equal(s.store.stats.reads, reads, "Non-cron execution must fail before looking up household data");
    assert.deepEqual(s.store.peek(), before);
  }
});

test("discoverable reader retains V2 invocation and exact-job execution guards", async () => {
  const s = await authoritativeRegistration();
  const registration = s.registrations.find(({ options }) => options.names.includes("household_reminder_read"));
  assert.equal(registration.factory.contextVersion, 2);
  const before = s.store.peek();
  const base = hostContext(s.config);
  const wrongJob = registration.factory.create({ ...base, sessionKey: "agent:main:cron:another-job" });
  await assert.rejects(wrongJob.execute("wrong-job", { taskId: "vacuum" }), { code: "NOT_AUTHORIZED" });
  const missingAuthority = registration.factory.create({ ...base, sessionKey: "agent:main:cron:native-existing-job", assertInvocationCurrent: undefined });
  await assert.rejects(missingAuthority.execute("no-authority", { taskId: "vacuum" }), { code: "NOT_AUTHORIZED" });
  const matching = registration.factory.create({ ...base, sessionKey: "agent:main:cron:native-existing-job" });
  const result = await matching.execute("matching-job", { taskId: "vacuum" });
  assert.equal(typeof result.details.reminderText, "string");
  assert.deepEqual(s.store.peek(), before);
});
