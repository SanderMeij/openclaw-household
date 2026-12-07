import { readNativePolicyConfig } from "./native-policy.js";
import { parseConfig, normalizeSender } from "./authorization.js";
import { fingerprint, validateState } from "./domain.js";
import { identifier, exactKeys, requireValue } from "./validation.js";
import { scheduleInstant } from "./schedule-time.js";

export function createReminderReader(api, store, settings, clock = () => new Date()) {
  return async (input, context, signal) => {
    exactKeys(input, ["taskId"]); identifier(input.taskId);
    const assertCurrent = () => {
      requireValue(typeof context.assertInvocationCurrent === "function", "NOT_AUTHORIZED", "An admitted scheduled agent turn is required");
      context.assertInvocationCurrent(); signal?.throwIfAborted();
      const config = settings.policySource === "local" ? readNativePolicyConfig() : context.getRuntimeConfig?.();
      requireValue(config?.plugins?.entries?.[api.id]?.enabled === true
        && fingerprint(parseConfig(config.plugins.entries[api.id].config)) === fingerprint(settings), "NOT_AUTHORIZED", "Household policy changed");
      const channel = config.channels?.whatsapp;
      const account = channel?.accounts?.[settings.whatsappAccountId] ?? {};
      const policy = { ...channel, ...account };
      requireValue(channel && channel.enabled !== false && account.enabled !== false && policy.groupPolicy !== "disabled"
        && settings.allowedSenders.every((sender) => (policy.groupAllowFrom ?? policy.allowFrom)?.some((entry) => normalizeSender(entry) === sender))
        && (!policy.groups || Object.hasOwn(policy.groups, "*") || Object.hasOwn(policy.groups, settings.sharedGroupId)), "NOT_AUTHORIZED", "Shared group access is disabled");
    };
    assertCurrent();
    const run = /^(?:agent:main:)?cron:([^:]+)(?::run:[^:]+)?$/u.exec(context.sessionKey ?? "");
    requireValue(run, "NOT_AUTHORIZED", "This scheduled turn is not bound to the requested task");
    const state = validateState(await store.withCurrent({ assertCurrent }).lookup(`household:${settings.householdId}`), settings);
    requireValue(state.operatingMode === "storage", "NOT_AUTHORIZED", "Storage cutover is not active");
    const task = Object.hasOwn(state.tasks, input.taskId) ? state.tasks[input.taskId] : null;
    requireValue(task && run && task.reminderReference?.jobId === run[1], "NOT_AUTHORIZED", "This scheduled turn is not bound to the requested task");
    const reference = task.reminderReference;
    requireValue(reference.delivery?.channel === "whatsapp" && reference.delivery.to === settings.sharedGroupId
      && reference.delivery.accountId === settings.whatsappAccountId, "NOT_AUTHORIZED", "The reminder is not bound to the shared group");
    const due = task.active && task.nextDueDate && reference.status === "scheduled"
      && reference.scheduledAt === scheduleInstant({ date: task.nextDueDate, localTime: task.reminderTime, timezone: settings.timezone })
      && clock().valueOf() >= Date.parse(reference.scheduledAt);
    assertCurrent();
    return { taskId: task.id, reminderText: due ? `Time for: ${task.label.replace(/[.!?]+$/u, "")}.` : "NO_REPLY",
      note: "Read-only notification decision; never a completion or a delivery receipt." };
  };
}
