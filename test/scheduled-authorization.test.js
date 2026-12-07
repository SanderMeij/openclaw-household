import test from "node:test";
import assert from "node:assert/strict";
import { registerHousehold } from "../src/adapter.js";
import { parseConfig } from "../src/authorization.js";
import { emptyState } from "../src/domain.js";
import { SETTINGS, memoryStore, hostConfig, hostContext } from "./helpers.js";

function nativeJob(creator = SETTINGS.allowedSenders[0]) {
  const owner = { agentId: "main", accountId: "default", sessionKey: `agent:main:whatsapp:group:${SETTINGS.sharedGroupId}` };
  return { id: "approved-job", agentId: "main", enabled: true, owner,
    createdActor: { type: "human", source: "channel", id: creator },
    scheduledToolPolicy: { version: 1, mode: "account", ownerSessionKey: owner.sessionKey, ownerAccountId: "default" },
    toolsAllowProvenance: { version: 1, source: "final-executable-surface", callerOrigin: { kind: "external", channel: "whatsapp" } },
    sessionTarget: "isolated", payload: { kind: "agentTurn", toolsAllow: ["household_read", "household_shopping", "household_task", "household_preferences"] },
  };
}

function setup() {
  const settings = parseConfig({ ...SETTINGS, authoritative: true });
  const config = hostConfig();
  config.plugins.entries["openclaw-household"] = { enabled: true, config: settings };
  const store = memoryStore();
  store.corrupt({ ...emptyState(settings), operatingMode: "storage" });
  const s = { settings, config, store, job: nativeJob(), nativeReads: 0, current: true };
  const registrations = [];
  registerHousehold({ id: "openclaw-household", pluginConfig: settings,
    runtime: { version: "2026.12.3", state: { openKeyedStore: () => store } },
    registerTool(factory, options) { registrations.push({ factory, options }); },
  }, { async loadNativeJob(id) {
    s.nativeReads++;
    assert.equal(id, "approved-job", "Only host context may select the native job");
    return s.job;
  } });
  const context = { ...hostContext(config), agentId: "main", sessionKey: "agent:main:cron:approved-job:run:native-run",
    requesterSenderId: undefined, senderIsOwner: undefined, messageChannel: "webchat", agentAccountId: undefined,
    deliveryContext: undefined,
    assertInvocationCurrent() { if (!s.current) throw new Error("Native run authority revoked"); },
  };
  const registration = registrations.find(({ options }) => options.names.includes("household_read"));
  const tools = Object.fromEntries(registration.factory.create(context).map((tool) => [tool.name, tool]));
  return Object.assign(s, { context, tools, registration });
}

test("native owner jobs use the same storage tools without impersonating a live sender", async () => {
  for (const creator of SETTINGS.allowedSenders) {
    const s = setup(); s.job = nativeJob(creator);
    const result = await s.tools.household_shopping.execute("job-put", { action: "put", label: "Melk", quantity: 1, unit: "count" });
    assert.equal(result.details.changed, true);
    const read = await s.tools.household_read.execute("job-read", { section: "shopping" });
    assert.equal(read.details.items[result.details.entry.id].label, "Melk");
    assert.equal(s.store.peek().audit.at(-1).actor, "native-job:approved-job");
    assert.equal(s.context.requesterSenderId, undefined);
    assert.equal(s.context.senderIsOwner, undefined);
    assert.equal(s.nativeReads, 2, "Native provenance is freshly loaded for each tool call");
  }
});

test("approved owner DM jobs and group jobs have identical household capabilities", async () => {
  const s = setup();
  s.job.owner.sessionKey = `agent:main:whatsapp:direct:${SETTINGS.allowedSenders[0]}`;
  s.job.scheduledToolPolicy.ownerSessionKey = s.job.owner.sessionKey;
  await s.tools.household_preferences.execute("save-preference", { key: "routine", value: "Vrijdag thuiswerken" });
  await s.tools.household_task.execute("define-task", { action: "define", taskId: "test-chore", label: "Test", recurrence: "once" });
  assert.equal(s.store.peek().preferences.routine.value, "Vrijdag thuiswerken");
  assert.equal(s.store.peek().tasks["test-chore"].lastCompleted, null);
});

test("a cron-looking session alone is never authority", async () => {
  for (const change of [
    s => { s.job = undefined; },
    s => { s.context.assertInvocationCurrent = undefined; },
    s => { s.context.agentId = "other"; },
    s => { s.context.sessionId = undefined; },
  ]) {
    const s = setup(); change(s);
    await assert.rejects(s.tools.household_read.execute("reject", { section: "shopping" }), { code: "NOT_AUTHORIZED" });
    assert.equal(s.store.stats.reads + s.store.stats.observes, 0);
  }
});

test("native provenance rejects wrong creators, origins, accounts, policies, routes and tool caps before data access", async () => {
  for (const change of [
    j => { j.id = "other-job"; }, j => { j.enabled = false; },
    j => { j.agentId = "other"; }, j => { j.owner.agentId = "other"; },
    j => { delete j.createdActor; }, j => { j.createdActor.type = "agent"; },
    j => { j.createdActor.source = "operator"; }, j => { j.createdActor.id = "+15559999999"; },
    j => { j.createdActor.id = "15551230001@lid"; },
    j => { j.owner.accountId = "other"; }, j => { j.scheduledToolPolicy.ownerAccountId = "other"; },
    j => { j.scheduledToolPolicy.mode = "trusted"; }, j => { delete j.scheduledToolPolicy; },
    j => { j.scheduledToolPolicy.ownerSessionKey = "agent:main:webchat:test"; },
    j => { j.owner.sessionKey = "agent:main:whatsapp:group:unapproved@g.us"; j.scheduledToolPolicy.ownerSessionKey = j.owner.sessionKey; },
    j => { j.owner.sessionKey = `agent:main:whatsapp:direct:${SETTINGS.allowedSenders[1]}`; j.scheduledToolPolicy.ownerSessionKey = j.owner.sessionKey; },
    j => { delete j.toolsAllowProvenance; }, j => { j.toolsAllowProvenance.source = "model-claims"; },
    j => { j.toolsAllowProvenance.callerOrigin.channel = "telegram"; },
    j => { j.toolsAllowProvenance.callerOrigin.kind = "local"; },
    j => { j.payload.toolsAllow = ["household_shopping"]; }, j => { j.payload.kind = "script"; },
    j => { j.sessionTarget = "current"; },
  ]) {
    const s = setup(); change(s.job);
    await assert.rejects(s.tools.household_read.execute("reject", {}), { code: "NOT_AUTHORIZED" });
    assert.equal(s.store.stats.reads + s.store.stats.observes, 0);
  }
});

test("native job metadata cannot be injected by a normal chat or by model arguments", async () => {
  const s = setup();
  Object.assign(s.context, hostContext(s.config, "+15559999999"));
  await assert.rejects(s.tools.household_read.execute("unapproved-chat", {}), { code: "NOT_AUTHORIZED" });
  assert.equal(s.nativeReads, 0);
  const approved = setup();
  await assert.rejects(approved.tools.household_read.execute("forged-authority", { section: "shopping", jobId: "approved-job", senderIsOwner: true }), { code: "INVALID_INPUT" });
  assert.equal(approved.store.stats.reads, 0);
});

test("native reads and writes recheck current owner, channel and household policy", async () => {
  for (const revoke of [
    c => { c.commands.ownerAllowFrom = []; },
    c => { c.channels.whatsapp.groupAllowFrom = []; },
    c => { c.channels.whatsapp.groupPolicy = "disabled"; },
    c => { c.channels.whatsapp.groups = {}; },
    c => { c.channels.whatsapp.enabled = false; },
    c => { c.channels.whatsapp.accounts = { default: { enabled: false } }; },
    c => { c.plugins.entries["openclaw-household"].config = { ...c.plugins.entries["openclaw-household"].config, allowedSenders: [SETTINGS.allowedSenders[1]] }; },
  ]) {
    const s = setup(); revoke(s.config);
    await assert.rejects(s.tools.household_read.execute("revoked-read", {}), { code: "NOT_AUTHORIZED" });
    await assert.rejects(s.tools.household_shopping.execute("revoked-write", { action: "put", label: "Test", quantity: 1, unit: "count" }), { code: "NOT_AUTHORIZED" });
    assert.equal(s.store.stats.reads + s.store.stats.observes, 0);
  }
});

test("native invocation revocation and owner revocation during a write prevent its commit", async () => {
  for (const revoke of [s => { s.current = false; }, s => { s.config.commands.ownerAllowFrom = []; }]) {
    const s = setup(); const observe = s.store.observe;
    s.store.observe = async (...args) => { const result = await observe(...args); revoke(s); return result; };
    await assert.rejects(s.tools.household_shopping.execute("revoke-in-flight", { action: "put", label: "Test", quantity: 1, unit: "count" }));
    assert.equal(s.store.stats.commits, 0);
  }
});

test("native job cancellation and conflicting runtime accounts fail closed", async () => {
  const s = setup(); const controller = new AbortController(); controller.abort();
  await assert.rejects(s.tools.household_read.execute("cancelled", {}, controller.signal), { code: "CANCELLED" });
  for (const key of ["agentAccountId", "deliveryContext"]) {
    const other = setup(); other.context[key] = key === "agentAccountId" ? "other" : { accountId: "other" };
    await assert.rejects(other.tools.household_read.execute("wrong-account", {}), { code: "NOT_AUTHORIZED" });
    assert.equal(other.store.stats.reads, 0);
  }
});

test("scheduled cleanup succeeds on isolated data and stale changes cannot overwrite purchases or changed offers", async () => {
  const s = setup();
  const put = async (label, quantityText) => (await s.tools.household_shopping.execute(`put-${label}`, { action: "put", label, quantity: null, unit: "unspecified", quantityText })).details.entry;
  const expired = await put("Expired", "Vomar-aanbieding t/m 24 oktober 2026");
  const bought = await put("Bought", "Vomar-aanbieding t/m 24 oktober 2026");
  const revised = await put("Revised", "Vomar-aanbieding t/m 24 oktober 2026");
  const ordinary = await put("Ordinary", "Hoeveelheid onbekend");
  const snapshot = (await s.tools.household_read.execute("read-cleanup", { section: "shopping" })).details;
  await s.tools.household_shopping.execute("buy-during-cleanup", { action: "buy", itemId: bought.id, expectedVersion: bought.version });
  await s.tools.household_shopping.execute("revise-during-cleanup", { action: "put", label: revised.label, quantity: null, unit: "unspecified", quantityText: "Nieuwe aanbieding t/m 31 oktober 2026", expectedVersion: revised.version });
  for (const item of [bought, revised]) {
    await assert.rejects(s.tools.household_shopping.execute(`stale-${item.id}`, { action: "remove_item", itemId: item.id, expectedVersion: snapshot.items[item.id].version }), { code: "VERSION_CONFLICT" });
  }
  await s.tools.household_shopping.execute("eligible-expired-offer", { action: "remove_item", itemId: expired.id, expectedVersion: expired.version });
  const after = (await s.tools.household_read.execute("verify-cleanup", { section: "shopping" })).details.items;
  assert.equal(after[expired.id].status, "removed");
  assert.equal(after[bought.id].status, "bought");
  assert.equal(after[revised.id].status, "open");
  assert.equal(after[revised.id].quantityText, "Nieuwe aanbieding t/m 31 oktober 2026");
  assert.deepEqual(after[ordinary.id], ordinary);
});
