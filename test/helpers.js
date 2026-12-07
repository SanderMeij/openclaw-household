import { parseConfig } from "../src/authorization.js";

export const SETTINGS = parseConfig({
  householdId: "test-home", allowedSenders: ["+15551230001", "+15551230002"],
  whatsappAccountId: "default", sharedGroupId: "120000000000000001@g.us",
  timezone: "Europe/Amsterdam", reminderTime: "10:00",
});

export function memoryStore() {
  let value;
  let revision = 0;
  const stats = { reads: 0, observes: 0, commits: 0 };
  const base = {
    stats,
    async lookup() { stats.reads++; return structuredClone(value); },
    async observe() { stats.observes++; return { value: structuredClone(value), comparison: String(revision) }; },
    async compareAndApply(_key, comparison, intent) {
      if (comparison !== String(revision)) return { status: "conflict", current: await base.observe() };
      value = structuredClone(intent.value);
      revision++;
      stats.commits++;
      return { status: "applied" };
    },
    withCurrent({ assertCurrent }) {
      return Object.fromEntries(["lookup", "observe", "compareAndApply"].map((name) => [name, async (...args) => {
        assertCurrent();
        const result = await base[name](...args);
        assertCurrent();
        return result;
      }]));
    },
    peek: () => structuredClone(value),
    corrupt(next) { value = next; revision++; },
  };
  return base;
}

export function authority(sender = SETTINGS.allowedSenders[0]) {
  let active = true;
  const assert = () => { if (!active) throw new Error("revoked"); };
  return { sender, sessionId: `session-${sender}`, assertRead: assert, assertWrite: assert, revoke() { active = false; } };
}

export function hostConfig() {
  return {
    plugins: { entries: { "openclaw-household": { config: SETTINGS } } },
    channels: { whatsapp: {
      enabled: true, dmPolicy: "allowlist", allowFrom: [...SETTINGS.allowedSenders],
      groupPolicy: "allowlist", groupAllowFrom: [...SETTINGS.allowedSenders], groups: { "*": {} },
    } },
    commands: { ownerAllowFrom: SETTINGS.allowedSenders.map((sender) => `whatsapp:${sender}`) },
  };
}

export function hostContext(config = hostConfig(), sender = SETTINGS.allowedSenders[0]) {
  return {
    messageChannel: "whatsapp", agentAccountId: "default", deliveryContext: { accountId: "default" },
    requesterSenderId: sender, senderIsOwner: true,
    sessionKey: `agent:main:whatsapp:direct:${sender}`, sessionId: `session-${sender}`,
    assertInvocationCurrent() {}, getRuntimeConfig: () => config,
  };
}
