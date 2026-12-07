import test from "node:test";
import assert from "node:assert/strict";
import { registerHousehold } from "../src/adapter.js";
import { normalizeSender } from "../src/authorization.js";
import { SETTINGS, memoryStore, hostConfig, hostContext } from "./helpers.js";

function setup(contextChanges = {}, config = hostConfig()) {
  const store = memoryStore();
  let registration;
  const api = {
    id: "openclaw-household", pluginConfig: SETTINGS,
    runtime: { version: "2026.12.3", state: { openKeyedStore: () => store }, config: { current: () => config } },
    registerTool(factory, options) { registration = { factory, options }; },
  };
  registerHousehold(api);
  const context = Object.assign(hostContext(config), contextChanges);
  const tools = Object.fromEntries(registration.factory.create(context).map((tool) => [tool.name, tool]));
  return { api, config, context, tools, store, registration };
}

test("registration uses required live V2 context and optional narrow tools", () => {
  const s = setup();
  assert.equal(s.registration.factory.contextVersion, 2);
  assert.equal(s.registration.options.optional, true);
  assert.deepEqual(s.registration.options.names.sort(), ["household_kitchen_read", "household_pantry", "household_preferences", "household_read", "household_recipe", "household_shopping", "household_task"]);
});

test("both configured senders can use the shared store from DMs or groups", async () => {
  const first = setup();
  await first.tools.household_shopping.execute("first", { action: "put", label: "Melk", quantity: 1, unit: "count" });
  const groupContext = {
    ...hostContext(first.config, SETTINGS.allowedSenders[1]),
    sessionKey: `agent:main:whatsapp:group:${SETTINGS.sharedGroupId}`,
    nativeChannelId: SETTINGS.sharedGroupId,
  };
  const tools = first.registration.factory.create(groupContext);
  const read = tools.find((tool) => tool.name === "household_read");
  const result = await read.execute("second", { section: "shopping" });
  assert.equal(Object.values(result.details.items)[0].label, "Melk");
});

test("sender normalization never maps WhatsApp LIDs or display names to phone identities", () => {
  assert.equal(normalizeSender("15551230001@s.whatsapp.net"), "+15551230001");
  assert.equal(normalizeSender("whatsapp:+15551230001"), "+15551230001");
  assert.equal(normalizeSender("15551230001@lid"), null);
  assert.equal(normalizeSender("Alice (+15551230001)"), null);
});

test("unconfigured sender, wrong channel/account and missing live authority fail before data access", async () => {
  for (const changes of [
    { requesterSenderId: "+15559999999" },
    { requesterSenderId: undefined },
    { messageChannel: "webchat" },
    { agentAccountId: "other" },
    { deliveryContext: { accountId: "other" } },
    { assertInvocationCurrent: undefined },
    { sessionId: undefined },
  ]) {
    const s = setup(changes);
    await assert.rejects(s.tools.household_read.execute("read", {}), { code: "NOT_AUTHORIZED" });
    assert.equal(s.store.stats.reads + s.store.stats.observes, 0);
  }
});

test("a non-owner may read shared data but cannot change it", async () => {
  const s = setup({ senderIsOwner: false });
  await s.tools.household_read.execute("read", {});
  await assert.rejects(s.tools.household_shopping.execute("write", { action: "put", label: "Milk", quantity: 1, unit: "count" }), { code: "NOT_AUTHORIZED" });
  assert.equal(s.store.stats.commits, 0);
});

test("channel access, owner access and plugin membership are rechecked on every operation", async () => {
  for (const revoke of [
    (config) => { config.channels.whatsapp.allowFrom = []; },
    (config) => { config.commands.ownerAllowFrom = []; },
    (config) => { config.plugins.entries["openclaw-household"].config = { ...SETTINGS, allowedSenders: [SETTINGS.allowedSenders[1]] }; },
  ]) {
    const s = setup();
    revoke(s.config);
    await assert.rejects(s.tools.household_shopping.execute("write", { action: "put", label: "Milk", quantity: 1, unit: "count" }), { code: "NOT_AUTHORIZED" });
    assert.equal(s.store.stats.commits, 0);
  }
});

test("revocation while preparing a change prevents its commit", async () => {
  const s = setup();
  const original = s.store.observe;
  s.store.observe = async (...args) => {
    const result = await original(...args);
    s.config.commands.ownerAllowFrom = [];
    return result;
  };
  await assert.rejects(s.tools.household_shopping.execute("write", { action: "put", label: "Milk", quantity: 1, unit: "count" }), { code: "NOT_AUTHORIZED" });
  assert.equal(s.store.stats.commits, 0);
});

test("current group restrictions and cancellation are enforced", async () => {
  const s = setup({
    sessionKey: `agent:main:whatsapp:group:${SETTINGS.sharedGroupId}`,
    nativeChannelId: SETTINGS.sharedGroupId,
  });
  s.config.channels.whatsapp.groups = {};
  await assert.rejects(s.tools.household_read.execute("read", {}), { code: "NOT_AUTHORIZED" });
  const dm = setup();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(dm.tools.household_read.execute("read", {}, controller.signal), { code: "CANCELLED" });
});

test("model-selected authority or filesystem fields are not accepted", async () => {
  const s = setup();
  for (const extra of [{ actor: SETTINGS.allowedSenders[0] }, { path: "/etc/passwd" }, { householdId: "another-home" }, { to: "+15559999999" }]) {
    await assert.rejects(s.tools.household_shopping.execute("write", { action: "put", label: "Milk", quantity: 1, unit: "count", ...extra }), { code: "INVALID_INPUT" });
  }
  assert.equal(s.store.stats.commits, 0);
});

test("unavailable required storage methods or an untested host are refused", () => {
  const s = setup();
  assert.throws(() => registerHousehold({ ...s.api, runtime: { ...s.api.runtime, version: "2026.10.5" } }), { code: "HOST_UNSUPPORTED" });
  assert.throws(() => registerHousehold({ ...s.api, runtime: { ...s.api.runtime, state: { openKeyedStore: () => ({}) } } }), { code: "HOST_UNSUPPORTED" });
});

test("an installed but unconfigured plugin exposes no runnable tools or storage", () => {
  let factory;
  registerHousehold({
    id: "openclaw-household", pluginConfig: {},
    runtime: { version: "2026.12.3", state: { openKeyedStore() { throw new Error("must not open"); } } },
    registerTool(value) { factory = value; },
  });
  assert.equal(factory.create(hostContext()), null);
});
