import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHousehold } from "../src/adapter.js";
import { KITCHEN_SCHEMAS } from "../src/kitchen-tools.js";
import { SETTINGS, hostConfig, hostContext } from "./helpers.js";
import { RECIPE, PANTRY, PRESENT, keyedMemoryStore } from "./kitchen-helpers.js";

function setup(changes = {}, authoritative = false) {
  const settings = { ...SETTINGS, authoritative }, config = hostConfig();
  config.plugins.entries["openclaw-household"] = { enabled: true, config: settings };
  const store = keyedMemoryStore(), registrations = [];
  const owner = { agentId: "main", accountId: "default", sessionKey: `agent:main:whatsapp:group:${settings.sharedGroupId}` };
  const job = { id: "kitchen-test-job", agentId: "main", enabled: true, owner, sessionTarget: "isolated",
    createdActor: { type: "human", source: "channel", id: settings.allowedSenders[0] },
    scheduledToolPolicy: { version: 1, mode: "account", ownerSessionKey: owner.sessionKey, ownerAccountId: "default" },
    toolsAllowProvenance: { version: 1, source: "final-executable-surface", callerOrigin: { kind: "external", channel: "whatsapp" } },
    payload: { kind: "agentTurn", toolsAllow: Object.keys(KITCHEN_SCHEMAS) } };
  const api = { id: "openclaw-household", pluginConfig: settings,
    runtime: { version: "2026.12.3", state: { openKeyedStore(options) {
      assert.deepEqual(options, { namespace: "household-records", retention: "retained" }); return store;
    } } },
    registerTool(factory, options) { registrations.push({ factory, options }); },
    registerService() { assert.fail("No service"); }, registerHttpRoute() { assert.fail("No HTTP route"); },
  };
  registerHousehold(api, { loadNativeJob: async () => job });
  const context = Object.assign(hostContext(config), changes);
  const create = (ctx) => Object.fromEntries(registrations[0].factory.create(ctx).map((tool) => [tool.name, tool]));
  return { settings, config, store, registrations, job, context, create, tools: create(context) };
}
const read = (s) => s.tools.household_kitchen_read.execute("read", {});
const save = (s) => s.tools.household_recipe.execute("save", RECIPE);

test("three optional kitchen V2 tools match manifest contracts and accept no identity/destination inputs", () => {
  const s = setup(); const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url)));
  assert.equal(s.registrations[0].factory.contextVersion, 2); assert.equal(s.registrations[0].options.optional, true);
  for (const [name, schema] of Object.entries(KITCHEN_SCHEMAS)) {
    assert(s.registrations[0].options.names.includes(name)); assert(manifest.contracts.tools.includes(name));
    assert.deepEqual(s.tools[name].parameters, schema); assert.equal(schema.additionalProperties, false);
    for (const key of ["actor", "sender", "householdId", "path", "to", "observedAt", "reportedBy"]) assert(!Object.hasOwn(schema.properties, key));
  }
});

test("both owners share kitchen records across DMs and admitted groups without accessing household keys", async () => {
  const s = setup(); const saved = await save(s); assert.equal(saved.details.version, 1);
  for (const sender of SETTINGS.allowedSenders) {
    const ctx = { ...hostContext(s.config, sender), nativeChannelId: SETTINGS.sharedGroupId, sessionKey: `agent:main:whatsapp:group:${SETTINGS.sharedGroupId}` };
    const tools = s.create(ctx);
    const result = await tools.household_kitchen_read.execute("get", { section: "recipes", recipeId: RECIPE.recipeId });
    assert.equal(result.details.recipe.title, RECIPE.title); assert.equal(result.details.untrustedKitchenData, true);
    assert.deepEqual(JSON.parse(result.content[0].text), result.details);
  }
  assert(s.store.stats.keys.every((key) => key === `kitchen:${SETTINGS.householdId}`));
});

test("non-owner kitchen reads are permitted but every kitchen write requires current explicit owner authority", async () => {
  const s = setup({ senderIsOwner: false }); await read(s);
  await assert.rejects(save(s), { code: "NOT_AUTHORIZED" });
  await assert.rejects(s.tools.household_pantry.execute("pantry", PANTRY), { code: "NOT_AUTHORIZED" });
  assert.equal(s.store.stats.commits, 0);
});

test("wrong channel, sender, account, missing invocation and backend/subagent calls fail before kitchen access", async () => {
  for (const changes of [{ requesterSenderId: "+15559999999" }, { messageChannel: "telegram" }, { messageChannel: "webchat", sessionKey: "agent:main" },
    { messageChannel: "webchat", sessionKey: "agent:main:subagent:example" }, { agentAccountId: "other" }, { deliveryContext: { accountId: "other" } },
    { assertInvocationCurrent: undefined }, { sessionId: undefined }]) {
    const s = setup(changes);
    await assert.rejects(read(s), { code: "NOT_AUTHORIZED" }); await assert.rejects(save(s), { code: "NOT_AUTHORIZED" });
    assert.equal(s.store.stats.reads + s.store.stats.observes, 0);
  }
});

test("current membership, plugin, household, account and group revocations apply to kitchen tools", async () => {
  for (const revoke of [
    s => { s.config.channels.whatsapp.allowFrom = []; }, s => { s.config.channels.whatsapp.enabled = false; },
    s => { s.config.plugins.entries["openclaw-household"].enabled = false; },
    s => { s.config.plugins.entries["openclaw-household"].config = { ...s.settings, householdId: "other-home" }; },
    s => { s.config.plugins.entries["openclaw-household"].config = { ...s.settings, allowedSenders: [SETTINGS.allowedSenders[1]] }; },
    s => { s.config.channels.whatsapp.accounts = { default: { enabled: false } }; },
  ]) {
    const s = setup(); revoke(s); await assert.rejects(read(s), { code: "NOT_AUTHORIZED" });
    assert.equal(s.store.stats.reads, 0);
  }
  const group = setup({ nativeChannelId: SETTINGS.sharedGroupId, sessionKey: `agent:main:whatsapp:group:${SETTINGS.sharedGroupId}` });
  group.config.channels.whatsapp.groups = {};
  await assert.rejects(read(group), { code: "NOT_AUTHORIZED" });
});

test("kitchen cancellation, input-commit restrictions and in-flight owner revocation prevent writes", async () => {
  const s = setup(); const controller = new AbortController(); controller.abort();
  await assert.rejects(s.tools.household_pantry.execute("cancelled", PANTRY, controller.signal), { code: "CANCELLED" });
  const restricted = setup({ assertInputCommitAllowed() { throw new Error("input commit restricted"); } });
  await assert.rejects(save(restricted), /input commit restricted/u); assert.equal(restricted.store.stats.observes, 0);
  const revoked = setup(); const observe = revoked.store.observe;
  revoked.store.observe = async (...args) => { const result = await observe(...args); revoked.config.commands.ownerAllowFrom = []; return result; };
  await assert.rejects(save(revoked), { code: "NOT_AUTHORIZED" }); assert.equal(revoked.store.stats.commits, 0);
});

test("kitchen disclosure rechecks current channel policy after storage lookup", async () => {
  const s = setup(); await save(s); const lookup = s.store.lookup;
  s.store.lookup = async (...args) => { const result = await lookup(...args); s.config.channels.whatsapp.allowFrom = []; return result; };
  await assert.rejects(read(s), { code: "NOT_AUTHORIZED" });
});

test("trusted native owner jobs require exact kitchen delegation and retain the real job actor", async () => {
  const s = setup({ agentId: "main", sessionKey: "agent:main:cron:kitchen-test-job:run:test-run", messageChannel: "webchat",
    requesterSenderId: undefined, senderIsOwner: undefined, agentAccountId: undefined, deliveryContext: undefined }, true);
  const before = structuredClone(s.job);
  await s.tools.household_pantry.execute("native-create", PANTRY);
  await s.tools.household_pantry.execute("native-observe", { action: "observe", pantryItemId: PANTRY.pantryItemId, expectedVersion: 1, stock: PRESENT });
  assert.equal(s.store.peek().audit.at(-1).actor, "native-job:kitchen-test-job");
  assert.equal(s.store.peek().pantry[PANTRY.pantryItemId].stock.reportedBy, "native-job:kitchen-test-job");
  assert.deepEqual(s.job, before);
  s.job.payload.toolsAllow = ["household_read"];
  await assert.rejects(read(s), { code: "NOT_AUTHORIZED" });
  s.job.payload.toolsAllow = Object.keys(KITCHEN_SCHEMAS); s.job.toolsAllowProvenance.callerOrigin = { kind: "unknown" };
  await assert.rejects(read(s), { code: "NOT_AUTHORIZED" });
});
