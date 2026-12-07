import { requireValue, identifier, object, text, timezone, timeOnly } from "./validation.js";
import { readNativePolicyConfig } from "./native-policy.js";

export function normalizeSender(value) {
  if (typeof value !== "string") return null;
  const candidate = value.replace(/^whatsapp:/u, "").replace(/@s\.whatsapp\.net$/u, "");
  if (!/^\+?[1-9][0-9]{7,14}$/u.test(candidate)) return null;
  return candidate.startsWith("+") ? candidate : `+${candidate}`;
}

export function parseConfig(raw) {
  object(raw, "Plugin configuration");
  const allowed = raw.allowedSenders;
  requireValue(Array.isArray(allowed) && allowed.length >= 1 && allowed.length <= 16
    && allowed.every((sender) => typeof sender === "string" && /^\+[1-9][0-9]{7,14}$/u.test(sender))
    && new Set(allowed).size === allowed.length, "NOT_CONFIGURED", "Configure explicit E.164 allowedSenders");
  requireValue(typeof raw.sharedGroupId === "string" && /^[0-9]+@g\.us$/u.test(raw.sharedGroupId),
    "NOT_CONFIGURED", "Configure the explicit shared WhatsApp group");
  return Object.freeze({
    householdId: identifier(raw.householdId, "Household id"),
    allowedSenders: Object.freeze([...allowed]),
    whatsappAccountId: text(raw.whatsappAccountId, "WhatsApp account", 64),
    sharedGroupId: raw.sharedGroupId,
    timezone: timezone(raw.timezone ?? "Europe/Amsterdam"),
    reminderTime: timeOnly(raw.reminderTime ?? "10:00"),
    authoritative: raw.authoritative === true,
    policySource: raw.policySource === "local" ? "local" : "context",
  });
}

export function authorizeContext(api, context, settings, signal, delegation = null) {
  const sender = normalizeSender(delegation?.creator ?? context.requesterSenderId);
  const assertCurrent = (mutating = false) => {
    requireValue(typeof context.assertInvocationCurrent === "function", "NOT_AUTHORIZED", "A live host invocation is required");
    context.assertInvocationCurrent();
    delegation?.assertCurrent();
    requireValue(!signal?.aborted, "CANCELLED", "The tool invocation was cancelled");
    requireValue((delegation || context.messageChannel === "whatsapp") && sender && settings.allowedSenders.includes(sender),
      "NOT_AUTHORIZED", "Only configured WhatsApp household members may use this tool");
    requireValue(typeof context.sessionId === "string" && context.sessionId.length > 0,
      "NOT_AUTHORIZED", "Missing host session identity");
    const runtimeConfig = settings.policySource === "local" ? readNativePolicyConfig()
      : context.getRuntimeConfig?.() ?? api.runtime.config?.current?.();
    requireValue(runtimeConfig && typeof runtimeConfig === "object", "NOT_AUTHORIZED", "Current host policy is unavailable");
    requireValue(runtimeConfig.plugins?.entries?.[api.id]?.enabled !== false, "NOT_AUTHORIZED", "Household plugin is disabled");
    const liveSettings = parseConfig(runtimeConfig.plugins?.entries?.[api.id]?.config ?? {});
    requireValue(liveSettings.householdId === settings.householdId
      && liveSettings.sharedGroupId === settings.sharedGroupId
      && liveSettings.whatsappAccountId === settings.whatsappAccountId
      && liveSettings.timezone === settings.timezone
      && liveSettings.reminderTime === settings.reminderTime
      && liveSettings.authoritative === settings.authoritative
      && liveSettings.policySource === settings.policySource
      && liveSettings.allowedSenders.includes(sender), "NOT_AUTHORIZED", "Household configuration changed or access was revoked");
    const routeAccount = context.deliveryContext?.accountId;
    const account = delegation?.accountId ?? context.agentAccountId ?? routeAccount;
    requireValue(account === settings.whatsappAccountId
      && (!context.agentAccountId || context.agentAccountId === account)
      && (!routeAccount || routeAccount === account), "NOT_AUTHORIZED", "WhatsApp account mismatch");
    const channel = runtimeConfig.channels?.whatsapp;
    requireValue(channel && channel.enabled !== false, "NOT_AUTHORIZED", "WhatsApp is disabled");
    const accountPolicy = channel.accounts?.[account] ?? {};
    requireValue(accountPolicy.enabled !== false, "NOT_AUTHORIZED", "WhatsApp account is disabled");
    const policy = { ...channel, ...accountPolicy };
    const group = delegation ? Boolean(delegation.groupId) : context.nativeChannelId?.endsWith("@g.us")
      || context.sessionKey?.includes(":whatsapp:group:");
    const groupId = delegation?.groupId ?? context.nativeChannelId;
    const admitted = group ? (policy.groupAllowFrom ?? policy.allowFrom) : policy.allowFrom;
    requireValue((group ? policy.groupPolicy : policy.dmPolicy) !== "disabled"
      && Array.isArray(admitted) && admitted.some((entry) => entry === "*" || normalizeSender(entry) === sender),
    "NOT_AUTHORIZED", "Current channel policy no longer admits this sender");
    if (group && policy.groups) {
      requireValue(groupId && (Object.hasOwn(policy.groups, "*")
        || Object.hasOwn(policy.groups, groupId)), "NOT_AUTHORIZED", "This group is no longer admitted");
    }
    if (mutating || delegation) {
      requireValue((delegation || context.senderIsOwner === true)
        && runtimeConfig.commands?.ownerAllowFrom?.some((entry) => normalizeSender(entry) === sender),
      "NOT_AUTHORIZED", "Current explicit owner authority is required to change household records");
      if (mutating) context.assertInputCommitAllowed?.();
    }
    return sender;
  };
  assertCurrent(false);
  return {
    sender: delegation?.actor ?? sender,
    sessionId: context.sessionId,
    assertRead: () => assertCurrent(false),
    assertWrite: () => assertCurrent(true),
  };
}
