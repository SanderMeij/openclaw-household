import { createHash } from "node:crypto";
import { validateReminderCommand, recordReminder, reminderSummary, REMINDER_HISTORY_LIMIT } from "./reminder-bookkeeping.js";
import {
  requireValue, exactKeys, object, text, identifier, integer, dateOnly, addDays,
  timeOnly, unit, own, expectVersion, localDate,
} from "./validation.js";

export const LIMITS = Object.freeze({ tasks: 200, items: 500, staples: 200, receipts: 512, audit: 200, bytes: 768 * 1024 });
const digest = (value) => createHash("sha256").update(value).digest("hex");
export const itemId = (label, measure) => `item-${digest(`${label.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase()}\0${measure}`).slice(0, 24)}`;

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function dependency(value) {
  if (value === null) return null;
  exactKeys(value, ["taskId", "minDays", "preferredDays", "maxDays"]);
  const result = {
    taskId: identifier(value.taskId, "Dependency task"),
    minDays: integer(value.minDays, "Minimum offset", 0, 365),
    preferredDays: integer(value.preferredDays, "Preferred offset", 0, 365),
    maxDays: integer(value.maxDays, "Maximum offset", 0, 365),
  };
  requireValue(result.minDays <= result.preferredDays && result.preferredDays <= result.maxDays,
    "INVALID_INPUT", "Dependency offsets must satisfy minimum ≤ preferred ≤ maximum");
  return result;
}

export function validateCommand(kind, input) {
  object(input);
  if (kind === "read") {
    exactKeys(input, ["section", "taskId"]);
    const section = input.section ?? "overview";
    requireValue(["overview", "tasks", "shopping", "pending", "audit", "preferences", "reminders"].includes(section), "INVALID_INPUT", "Unknown section");
    return { section, ...(input.taskId === undefined ? {} : { taskId: identifier(input.taskId) }) };
  }
  const version = input.expectedVersion === undefined ? {} : { expectedVersion: integer(input.expectedVersion, "Expected version", 1, 1_000_000_000) };
  if (kind === "preferences") {
    exactKeys(input, ["key", "value", "expectedVersion"]);
    return { key: identifier(input.key, "Preference key"), value: text(input.value, "Preference", 16000), ...version };
  }
  if (kind === "task") {
    const taskId = identifier(input.taskId, "Task id");
    const base = { action: input.action, taskId, ...version };
    const reminderRequest = () => {
      requireValue(input.reminderRequested === undefined || input.reminderRequested === true,
        "INVALID_INPUT", "Only an explicit reminder request may set reminderRequested:true; omission does not cancel existing reminders");
      return input.reminderRequested === true ? { reminderRequested: true } : {};
    };
    switch (input.action) {
      case "define": {
        exactKeys(input, ["action", "taskId", "label", "intervalDays", "reminderTime", "reminderRequested", "dueDate", "dependency", "expectedVersion", "recurrence"]);
        requireValue(input.recurrence === undefined || ["once", "recurring"].includes(input.recurrence), "INVALID_INPUT", "Unknown recurrence");
        requireValue(input.recurrence !== "once" || input.intervalDays === undefined, "INVALID_INPUT", "A one-off task has no interval");
        return {
          ...base, ...reminderRequest(), label: text(input.label, "Task label"), recurrence: input.recurrence ?? "recurring",
          intervalDays: input.recurrence === "once" ? null : integer(input.intervalDays, "Interval", 1, 3650),
          ...(input.reminderTime === undefined ? {} : { reminderTime: timeOnly(input.reminderTime) }),
          ...(input.dueDate === undefined ? {} : { dueDate: dateOnly(input.dueDate) }),
          ...(input.dependency === undefined ? {} : { dependency: dependency(input.dependency) }),
        };
      }
      case "complete":
        exactKeys(input, ["action", "taskId", "completedDate", "expectedVersion"]);
        return { ...base, completedDate: dateOnly(input.completedDate) };
      case "reschedule":
        exactKeys(input, ["action", "taskId", "dueDate", "expectedVersion", "reminderRequested"]);
        return { ...base, ...reminderRequest(), dueDate: dateOnly(input.dueDate) };
      case "archive":
        exactKeys(input, ["action", "taskId", "expectedVersion"]);
        return base;
      case "record_reminder":
        return validateReminderCommand(input, base);
      default:
        requireValue(false, "INVALID_INPUT", "Unknown task action");
    }
  }
  requireValue(kind === "shopping", "INVALID_INPUT", "Unknown tool");
  const base = { action: input.action, ...version };
  switch (input.action) {
    case "put":
    case "set_staple":
      exactKeys(input, ["action", "label", "quantity", "unit", "quantityText", "expectedVersion"]);
      if (input.unit === "unspecified" || input.quantity === null) {
        requireValue(input.action === "put" && input.unit === "unspecified" && input.quantity === null,
          "INVALID_INPUT", "Only shopping items may have an unspecified quantity; keep staple targets explicit");
        return { ...base, label: text(input.label, "Item label"), quantity: null, unit: "unspecified", quantityText: text(input.quantityText, "Unnormalized quantity", 500) };
      }
      return { ...base, label: text(input.label, "Item label"), quantity: integer(input.quantity, "Quantity", 1, 10_000_000), unit: unit(input.unit) };
    case "buy":
    case "remove_item":
    case "remove_staple":
      exactKeys(input, ["action", "itemId", "expectedVersion"]);
      return { ...base, itemId: identifier(input.itemId, "Item id") };
    case "set_stock": {
      exactKeys(input, ["action", "itemId", "lots", "expectedVersion"]);
      requireValue(Array.isArray(input.lots) && input.lots.length <= 100, "INVALID_INPUT", "Supply at most 100 confirmed stock lots; [] means confirmed no stock");
      const lots = input.lots.map((lot) => {
        exactKeys(lot, ["quantity", "expiresOn"]);
        return {
          quantity: integer(lot.quantity, "Stock quantity", 1, 10_000_000),
          expiresOn: lot.expiresOn === null ? null : dateOnly(lot.expiresOn),
        };
      });
      return { ...base, itemId: identifier(input.itemId, "Item id"), lots };
    }
    case "replenish":
    case "plan":
      exactKeys(input, ["action", "periodStart"]);
      return { action: input.action, periodStart: dateOnly(input.periodStart) };
    default:
      requireValue(false, "INVALID_INPUT", "Unknown shopping action");
  }
}

export function emptyState(settings) {
  return {
    schemaVersion: 1, householdId: settings.householdId, timezone: settings.timezone,
    // Fresh installations have no legacy storage to migrate.
    operatingMode: "storage",
    revision: 0, tasks: {}, shopping: { items: {}, staples: {} },
    outbox: {}, receipts: {}, audit: [],
  };
}

export function validateState(value, settings) {
  object(value, "Saved state");
  requireValue(value.schemaVersion === 1 && value.householdId === settings.householdId
    && value.timezone === settings.timezone && Number.isSafeInteger(value.revision) && value.revision >= 0,
  "STATE_INVALID", "Saved state schema or household configuration does not match; explicit migration is required");
  for (const part of [value.tasks, value.shopping, value.shopping?.items, value.shopping?.staples, value.outbox, value.receipts]) {
    object(part, "Saved state section");
  }
  requireValue(Array.isArray(value.audit), "STATE_INVALID", "Saved audit is invalid");
  for (const [id, task] of Object.entries(value.tasks)) {
    requireValue(task && task.id === id && Number.isSafeInteger(task.version)
      && (task.recurrence === "once" ? task.intervalDays === null : Number.isSafeInteger(task.intervalDays) && task.intervalDays > 0) && typeof task.active === "boolean",
    "STATE_INVALID", "Saved task is invalid");
    identifier(id);
    text(task.label, "Saved task label");
    integer(task.version, "Saved task version", 1, 1_000_000_000);
    if (task.recurrence !== "once") integer(task.intervalDays, "Saved interval", 1, 3650);
    timeOnly(task.reminderTime);
    if (task.reminderRequested !== undefined) requireValue(typeof task.reminderRequested === "boolean",
      "STATE_INVALID", "Saved reminder request flag is invalid");
    if (task.dependency !== null) dependency(task.dependency);
    if (task.lastCompleted) dateOnly(task.lastCompleted.date);
    if (task.nextDueDate) dateOnly(task.nextDueDate);
    if (task.reminderHistory !== undefined) requireValue(Array.isArray(task.reminderHistory)
      && task.reminderHistory.length <= REMINDER_HISTORY_LIMIT && task.reminderHistory.every((entry) => entry && typeof entry === "object" && !Array.isArray(entry)),
    "STATE_INVALID", "Saved reminder history is invalid");
  }
  for (const records of [value.shopping.items, value.shopping.staples]) {
    for (const [id, entry] of Object.entries(records)) {
      identifier(id);
      requireValue(entry && entry.id === id && Number.isSafeInteger(entry.version), "STATE_INVALID", "Saved shopping record is invalid");
      unit(entry.unit);
      text(entry.label, "Saved shopping label");
      integer(entry.version, "Saved shopping version", 1, 1_000_000_000);
      if (entry.quantity === null) {
        requireValue(records === value.shopping.items && entry.unit === "unspecified", "STATE_INVALID", "Only a shopping item can have unknown quantity");
        text(entry.quantityText, "Saved unnormalized quantity", 500);
      } else integer(entry.quantity, "Saved quantity", 1, 10_000_000);
      if (records === value.shopping.items) {
        requireValue(["open", "bought", "removed"].includes(entry.status), "STATE_INVALID", "Invalid saved shopping status");
      } else {
        requireValue(typeof entry.active === "boolean", "STATE_INVALID", "Invalid saved staple status");
        if (entry.lastReplenishedPeriod !== null) dateOnly(entry.lastReplenishedPeriod);
        if (entry.stock !== null) {
          requireValue(entry.stock && Array.isArray(entry.stock.lots) && entry.stock.lots.length <= 100
            && Number.isFinite(new Date(entry.stock.observedAt).valueOf()), "STATE_INVALID", "Invalid saved stock observation");
          for (const lot of entry.stock.lots) {
            integer(lot.quantity, "Saved lot quantity", 1, 10_000_000);
            if (lot.expiresOn !== null) dateOnly(lot.expiresOn);
          }
        }
      }
    }
  }
  return value;
}

function requireTask(state, id) {
  const task = own(state.tasks, id);
  requireValue(task, "NOT_FOUND", "Task does not exist");
  return task;
}

function validateDependencyGraph(tasks, changedTask) {
  const visited = new Set([changedTask.id]);
  let next = changedTask.dependency?.taskId;
  while (next) {
    requireValue(!visited.has(next), "INVALID_INPUT", "Task dependencies must not form a cycle");
    visited.add(next);
    const parent = own(tasks, next);
    requireValue(parent?.active, "INVALID_INPUT", "Dependency must name an active existing task");
    next = parent.dependency?.taskId;
  }
}

function queueReminder(state, task, settings, context, reason) {
  // Dates/default times and old auto-generated upserts are not consent. Preserve
  // legacy recorded jobs and unresolved cancellations without migrating records.
  const intent = own(state.outbox, task.id);
  const requested = task.reminderRequested === true
    || ["scheduled", "delivered"].includes(task.reminderReference?.status);
  const retiringUnresolved = (!task.active || !task.nextDueDate) && intent?.status === "pending";
  if (!requested && !(intent?.kind === "disable_reminder" && intent.status === "pending") && !retiringUnresolved) return undefined;
  const kind = task.active && task.nextDueDate ? "upsert_reminder" : "disable_reminder";
  // Do not turn an unfinished cancellation into a fresh notification request.
  if (!requested && kind === "upsert_reminder") return undefined;
  const nextIntent = {
    id: `intent-${digest(`${settings.householdId}:${task.id}:${task.version}:${kind}`).slice(0, 24)}`,
    kind, taskId: task.id, taskVersion: task.version, status: "pending",
    declarationKey: `openclaw-household:${settings.householdId}:${task.id}`,
    schedule: kind === "upsert_reminder" ? {
      date: task.nextDueDate, localTime: task.reminderTime, timezone: settings.timezone,
    } : null,
    delivery: { channel: "whatsapp", accountId: settings.whatsappAccountId, to: settings.sharedGroupId },
    requestedAt: context.now, requestedBy: context.actor, reason,
  };
  state.outbox[task.id] = nextIntent;
  return { status: "pending", reminderScheduled: false, intentId: nextIntent.id };
}

function taskResult(state, task, changed, scheduling) {
  return { changed, task: structuredClone(task), scheduling: scheduling ?? {
    status: own(state.outbox, task.id)?.status ?? "not_requested", reminderScheduled: false,
  } };
}

function applyTask(state, command, settings, context) {
  const existing = own(state.tasks, command.taskId);
  if (command.action === "define") {
    requireValue(!existing || existing.active, "TASK_ARCHIVED", "Archived task ids cannot be silently reused");
    if (existing) {
      expectVersion(existing, command.expectedVersion);
      requireValue(command.dueDate === undefined, "INVALID_INPUT", "Use reschedule to change an existing task due date");
    } else {
      requireValue(Object.keys(state.tasks).length < LIMITS.tasks, "CAPACITY", "Household task limit reached");
      if (command.dueDate) requireValue(command.dueDate >= context.today, "INVALID_INPUT", "An initial task due date cannot be in the past");
    }
    const task = existing ? structuredClone(existing) : {
      id: command.taskId, version: 0, active: true, lastCompleted: null,
      nextDueDate: command.dueDate ?? null, dependency: null, dependencyReview: null,
      reminderTime: settings.reminderTime,
    };
    requireValue(!existing || (existing.recurrence ?? "recurring") === command.recurrence, "INVALID_INPUT", "Create a distinct task to change one-off versus recurring semantics");
    task.recurrence = command.recurrence;
    task.label = command.label;
    task.intervalDays = command.intervalDays;
    if (command.reminderRequested === true) task.reminderRequested = true;
    if (command.reminderTime !== undefined) task.reminderTime = command.reminderTime;
    if (command.dependency !== undefined) task.dependency = command.dependency;
    validateDependencyGraph(state.tasks, task);
    if (existing && stableJson(task) === stableJson(existing)) return taskResult(state, existing, false);
    task.dependencyReview = null;
    if (task.lastCompleted && task.recurrence !== "once" && existing?.intervalDays !== task.intervalDays) task.nextDueDate = addDays(task.lastCompleted.date, task.intervalDays);
    task.version++;
    state.tasks[task.id] = task;
    const scheduling = task.nextDueDate ? queueReminder(state, task, settings, context, "task_definition") : undefined;
    return taskResult(state, task, true, scheduling);
  }
  const task = requireTask(state, command.taskId);
  if (command.action === "record_reminder") {
    return recordReminder(state, task, command, settings, context);
  }
  requireValue(task.active, "TASK_ARCHIVED", "Task is archived");
  if (command.action === "complete") {
    requireValue(command.completedDate <= context.today, "INVALID_INPUT", "A future plan is not a completed chore");
    requireValue(!task.lastCompleted || command.completedDate >= task.lastCompleted.date,
      "STALE_COMPLETION", "This is older than the saved completion; clarify instead of moving the task backward");
    if (task.lastCompleted?.date === command.completedDate) return taskResult(state, task, false);
    if (command.expectedVersion !== undefined) expectVersion(task, command.expectedVersion);
    task.lastCompleted = { date: command.completedDate, reportedAt: context.now, reportedBy: context.actor };
    task.nextDueDate = task.recurrence === "once" ? null : addDays(command.completedDate, task.intervalDays);
    if (task.recurrence === "once") task.active = false;
    task.dependencyReview = null;
    task.version++;
    const scheduling = queueReminder(state, task, settings, context, "confirmed_completion");
    const reviews = [];
    for (const dependent of Object.values(state.tasks)) {
      if (!dependent.active || dependent.dependency?.taskId !== task.id) continue;
      const rule = dependent.dependency;
      dependent.dependencyReview = {
        parentTaskId: task.id, parentCompletedDate: command.completedDate,
        earliestDate: addDays(command.completedDate, rule.minDays),
        preferredDate: addDays(command.completedDate, rule.preferredDays),
        latestDate: addDays(command.completedDate, rule.maxDays),
        ownIntervalDueDate: dependent.lastCompleted ? addDays(dependent.lastCompleted.date, dependent.intervalDays) : null,
        status: "needs_confirmation",
      };
      dependent.version++;
      // Store a proposal, not a silently changed reminder. Overdue and
      // recently completed dependency conflicts need an explicit decision.
      if (dependent.nextDueDate) queueReminder(state, dependent, settings, context, "dependency_review_without_rescheduling");
      reviews.push({ taskId: dependent.id, ...dependent.dependencyReview });
    }
    return { ...taskResult(state, task, true, scheduling), dependencyReviews: reviews };
  }
  expectVersion(task, command.expectedVersion);
  if (command.action === "reschedule") {
    requireValue(command.dueDate >= context.today, "INVALID_INPUT", "An explicit task due date cannot be in the past");
    if (task.nextDueDate === command.dueDate && !task.dependencyReview
      && (command.reminderRequested !== true || task.reminderRequested === true)) return taskResult(state, task, false);
    task.nextDueDate = command.dueDate;
    if (command.reminderRequested === true) task.reminderRequested = true;
    task.dependencyReview = null;
  } else {
    requireValue(!Object.values(state.tasks).some((child) => child.active && child.dependency?.taskId === task.id),
      "DEPENDENTS_EXIST", "Remove or revise dependent-task rules explicitly before archiving their parent");
    task.active = false;
    task.nextDueDate = null;
  }
  task.version++;
  return taskResult(state, task, true, queueReminder(state, task, settings, context, command.action));
}

function newItem(label, quantity, measure) {
  return { id: itemId(label, measure), label, quantity, unit: measure, status: "open", version: 1 };
}

function requireShoppingEntry(map, id) {
  const result = own(map, id);
  requireValue(result, "NOT_FOUND", "Shopping record does not exist");
  return result;
}

export function shoppingPlan(state, periodStart, asOfDate) {
  const periodEnd = addDays(periodStart, 6);
  return {
    periodStart, periodEnd, asOfDate,
    items: Object.values(state.shopping.items).filter((item) => item.status === "open"),
    staples: Object.values(state.shopping.staples).filter((staple) => staple.active).map((staple) => {
      let reason = null;
      if (staple.stock === null) reason = "stock_unknown";
      else if (periodStart !== asOfDate) reason = "planning_period_needs_fresh_stock_check";
      else if (localDate(new Date(staple.stock.observedAt), state.timezone) !== asOfDate) reason = "stock_observation_stale";
      else if (staple.stock.lots.some((lot) => lot.expiresOn === null)) reason = "expiry_unknown";
      else if (staple.stock.lots.some((lot) => lot.expiresOn < periodEnd)) reason = "expiry_requires_consumption_plan";
      const stockQuantity = reason ? null : staple.stock.lots.reduce((total, lot) => total + lot.quantity, 0);
      return {
        id: staple.id, label: staple.label, unit: staple.unit, weeklyTarget: staple.quantity,
        stockQuantity, suggestedPurchase: reason ? null : Math.max(0, staple.quantity - stockQuantity),
        needsStockCheck: Boolean(reason), reason,
        stockObservedAt: staple.stock?.observedAt ?? null,
      };
    }),
    note: "Recorded stock can change after observation. Confirm current stock before buying; early expiry needs a consumption plan, not an invented deduction.",
  };
}

function applyShopping(state, command, settings, context) {
  const { items, staples } = state.shopping;
  if (command.action === "put" || command.action === "set_staple") {
    const map = command.action === "put" ? items : staples;
    const matched = Object.values(map).find((entry) => entry.label.normalize("NFKC").toLowerCase() === command.label.normalize("NFKC").toLowerCase());
    const existingItem = Object.values(items).find((entry) => entry.label.normalize("NFKC").toLowerCase() === command.label.normalize("NFKC").toLowerCase());
    const id = matched?.id ?? existingItem?.id ?? itemId(command.label, command.unit);
    const existing = own(map, id);
    if (existing) expectVersion(existing, command.expectedVersion);
    else requireValue(Object.keys(map).length < (map === items ? LIMITS.items : LIMITS.staples), "CAPACITY", "Shopping record limit reached");
    const entry = existing ? structuredClone(existing) : (map === items ? newItem(command.label, command.quantity, command.unit) : {
      id, label: command.label, unit: command.unit, quantity: command.quantity, version: 1,
      active: true, stock: null, lastReplenishedPeriod: null,
    });
    entry.quantity = command.quantity;
    entry.unit = command.unit;
    if (command.quantity === null) entry.quantityText = command.quantityText;
    else delete entry.quantityText;
    if (map === items) entry.status = "open";
    else entry.active = true;
    if (existing && stableJson(entry) === stableJson(existing)) return { changed: false, entry };
    if (existing) entry.version++;
    map[id] = entry;
    if (map === staples && !own(items, id)) {
      requireValue(Object.keys(items).length < LIMITS.items, "CAPACITY", "Shopping item limit reached");
      items[id] = newItem(command.label, command.quantity, command.unit);
    }
    return { changed: true, entry: structuredClone(entry) };
  }
  if (["buy", "remove_item", "remove_staple"].includes(command.action)) {
    const entry = requireShoppingEntry(command.action === "remove_staple" ? staples : items, command.itemId);
    const alreadyApplied = command.action === "remove_staple" ? !entry.active
      : entry.status === (command.action === "buy" ? "bought" : "removed");
    if (alreadyApplied) return { changed: false, entry: structuredClone(entry) };
    expectVersion(entry, command.expectedVersion);
    if (command.action === "remove_staple") entry.active = false;
    else entry.status = command.action === "buy" ? "bought" : "removed";
    entry.version++;
    // Buying is not a stock-count or an expiry-date observation.
    return { changed: true, entry: structuredClone(entry) };
  }
  if (command.action === "set_stock") {
    const staple = requireShoppingEntry(staples, command.itemId);
    expectVersion(staple, command.expectedVersion);
    staple.stock = { lots: structuredClone(command.lots), observedAt: context.now, reportedBy: context.actor };
    staple.version++;
    return { changed: true, entry: structuredClone(staple) };
  }
  const active = Object.values(staples).filter((staple) => staple.active);
  for (const staple of active) {
    if (staple.lastReplenishedPeriod && staple.lastReplenishedPeriod !== command.periodStart) {
      requireValue(command.periodStart >= addDays(staple.lastReplenishedPeriod, 7), "PERIOD_OVERLAP", "Do not restock overlapping or older weekly periods");
    }
  }
  const changed = [];
  for (const staple of active) {
    if (staple.lastReplenishedPeriod === command.periodStart) continue;
    const current = own(items, staple.id);
    if (!current) requireValue(Object.keys(items).length < LIMITS.items, "CAPACITY", "Shopping item limit reached");
    if (!current) items[staple.id] = newItem(staple.label, staple.quantity, staple.unit);
    else {
      current.quantity = current.status === "open" ? Math.max(current.quantity, staple.quantity) : staple.quantity;
      current.status = "open";
      current.version++;
    }
    staple.lastReplenishedPeriod = command.periodStart;
    staple.version++;
    changed.push(staple.id);
  }
  return { changed: changed.length > 0, replenished: changed, periodStart: command.periodStart, plan: shoppingPlan(state, command.periodStart, context.today) };
}

export function reduce(state, kind, command, settings, context) {
  if (kind === "preferences") {
    state.preferences ??= {};
    const previous = own(state.preferences, command.key);
    if (previous) expectVersion(previous, command.expectedVersion);
    else requireValue(Object.keys(state.preferences).length < 100, "CAPACITY", "Preference limit reached");
    const entry = { value: command.value, version: (previous?.version ?? 0) + 1, reportedBy: context.actor, reportedAt: context.now };
    state.preferences[command.key] = entry;
    return { changed: true, key: command.key, entry };
  }
  return kind === "task" ? applyTask(state, command, settings, context)
    : applyShopping(state, command, settings, context);
}

export function readSection(state, command, now = new Date().toISOString()) {
  const tasks = () => command.taskId ? [requireTask(state, command.taskId)] : Object.values(state.tasks);
  switch (command.section) {
    case "tasks": return { tasks: tasks().map((task) => ({ ...structuredClone(task), reminderSummary: reminderSummary(state, task, now) })) };
    case "reminders": return { asOf: now, schedulerVerified: false, reminders: tasks().map((task) => ({
      taskId: task.id, label: task.label, version: task.version, active: task.active,
      ...reminderSummary(state, task, now), reference: structuredClone(task.reminderReference ?? null),
      history: structuredClone(task.reminderHistory ?? []), intent: structuredClone(own(state.outbox, task.id) ?? null),
    })) };
    case "shopping": return structuredClone(state.shopping);
    case "preferences": return structuredClone(state.preferences ?? {});
    case "pending": return { schedulingWorkerEnabled: false, scheduler: "OpenClaw native cron; managed through conversation", intents: structuredClone(Object.values(state.outbox).filter((intent) => intent.status === "pending")) };
    case "audit": return { events: structuredClone(state.audit), retainedEventLimit: LIMITS.audit };
    default: return {
      schemaVersion: state.schemaVersion, revision: state.revision, timezone: state.timezone,
      activeTasks: Object.values(state.tasks).filter((task) => task.active).length,
      openShoppingItems: Object.values(state.shopping.items).filter((item) => item.status === "open").length,
      weeklyStaples: Object.values(state.shopping.staples).filter((staple) => staple.active).length,
      pendingReminderIntents: Object.values(state.outbox).filter((intent) => intent.status === "pending").length,
      schedulingWorkerEnabled: false,
    };
  }
}

export function fingerprint(value) { return digest(stableJson(value)); }
