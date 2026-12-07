import { exactKeys, requireValue, text, identifier, integer, dateOnly, own, expectVersion } from "./validation.js";
import { scheduleInstant } from "./schedule-time.js";

export const REMINDER_HISTORY_LIMIT = 8;
const SOURCE = "assistant-report-after-native-cron-tool";
const instant = (value) => {
  requireValue(typeof value === "string" && /^(?:20|21)[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/u.test(value)
    && Number.isFinite(Date.parse(value)), "INVALID_INPUT", "Supply an explicit timestamp with offset from the native cron result");
  dateOnly(value.slice(0, 10));
  return new Date(value).toISOString();
};

export function validateReminderCommand(input, base) {
  exactKeys(input, ["action", "taskId", "expectedVersion", "jobId", "scheduledAt", "status", "reason", "replacementTaskId", "expectedReplacementVersion", "runAt", "runId"]);
  requireValue(["scheduled", "disabled", "not_required", "delivered"].includes(input.status), "INVALID_INPUT", "Unknown reminder report status; delivery is not task completion");
  // Metadata edits advance the task version too, so two reports cannot silently
  // overwrite one another using the same stale expectedVersion.
  requireValue(base.expectedVersion !== undefined, "VERSION_CONFLICT", "Read the current task version before recording a reminder report");
  const command = { ...base, status: input.status };
  if (input.status === "not_required") {
    requireValue(input.scheduledAt === undefined && input.runAt === undefined && input.runId === undefined,
      "INVALID_INPUT", "A no-reminder report has no schedule or delivery receipt");
    requireValue(["no_recorded_job", "job_absent", "reassigned"].includes(input.reason), "INVALID_INPUT", "Supply the reason nothing needs disabling");
    command.reason = input.reason;
    if (input.reason === "no_recorded_job") {
      requireValue(input.jobId === undefined, "INVALID_INPUT", "Do not invent a job id when none was recorded");
    } else command.jobId = text(input.jobId, "Previous native reminder id", 128);
    if (input.reason === "reassigned") {
      command.replacementTaskId = identifier(input.replacementTaskId, "Replacement task");
      command.expectedReplacementVersion = integer(input.expectedReplacementVersion, "Replacement version", 1, 1_000_000_000);
    } else requireValue(input.replacementTaskId === undefined && input.expectedReplacementVersion === undefined, "INVALID_INPUT", "Only reassignment identifies a replacement task");
    return command;
  }
  requireValue(input.reason === undefined && input.replacementTaskId === undefined && input.expectedReplacementVersion === undefined,
    "INVALID_INPUT", "A scheduler or delivery report does not reassign a task");
  command.jobId = text(input.jobId, "Native reminder id", 128);
  command.scheduledAt = input.status === "disabled" ? null : instant(input.scheduledAt);
  if (input.status === "delivered") {
    command.runAt = instant(input.runAt);
    if (input.runId !== undefined) command.runId = text(input.runId, "Native run id", 128);
  } else requireValue(input.runAt === undefined && input.runId === undefined, "INVALID_INPUT", "Only delivery reports identify a run");
  return command;
}

function expectedTime(task, settings) {
  return task.active && task.nextDueDate ? scheduleInstant({ date: task.nextDueDate, localTime: task.reminderTime, timezone: settings.timezone }) : null;
}

export function recordReminder(state, task, command, settings, context) {
  expectVersion(task, command.expectedVersion);
  requireValue(task.version < 1_000_000_000, "CAPACITY", "Task version limit reached");
  const old = task.reminderReference;
  const intent = own(state.outbox, task.id);
  const otherOwners = (jobId) => Object.values(state.tasks).filter((other) => other.id !== task.id && other.active
    && other.reminderReference?.jobId === jobId && other.reminderReference.status === "scheduled" && other.nextDueDate);
  if (command.status === "not_required") {
    requireValue(!task.active && !task.nextDueDate && intent?.kind === "disable_reminder" && intent.status === "pending"
      && intent.taskVersion === task.version, "SCHEDULE_CONFLICT", "Only the current retired task's pending disable request can be closed");
    if (command.reason === "no_recorded_job") {
      requireValue(!old?.jobId, "SCHEDULE_CONFLICT", "A previous job was recorded; inspect that exact id instead");
    } else {
      requireValue(old?.jobId === command.jobId, "SCHEDULE_CONFLICT", "Report the exact previous job id, not a different job");
      const owners = otherOwners(command.jobId);
      if (command.reason === "reassigned") {
        requireValue(owners.length === 1 && owners[0].id === command.replacementTaskId,
          "SCHEDULE_CONFLICT", "The recorded job must belong to exactly one active replacement task");
        expectVersion(owners[0], command.expectedReplacementVersion);
        requireValue(owners[0].reminderReference.scheduledAt === expectedTime(owners[0], settings), "SCHEDULE_CONFLICT", "The replacement's saved schedule is stale");
      } else requireValue(owners.length === 0, "SCHEDULE_CONFLICT", "This job is referenced by an active task; do not report it absent or disabled");
    }
  } else {
    requireValue(otherOwners(command.jobId).length === 0, "SCHEDULE_CONFLICT", "Do not overwrite or disable another active task's reminder reference");
    if (command.status === "scheduled" || command.status === "delivered") {
      requireValue(expectedTime(task, settings) === command.scheduledAt, "SCHEDULE_CONFLICT", "The report does not match the current task date/time");
    }
    if (command.status === "delivered") {
      requireValue(old?.status === "scheduled" && old.jobId === command.jobId && old.scheduledAt === command.scheduledAt,
        "SCHEDULE_CONFLICT", "Delivery must identify this task's exact recorded occurrence");
      requireValue(Date.parse(command.runAt) >= Date.parse(command.scheduledAt) && Date.parse(command.runAt) <= Date.parse(context.now),
        "INVALID_INPUT", "The native run must be due and must not be in the future");
      requireValue(!intent || intent.status === "reported_scheduled" && intent.taskVersion === task.version,
        "SCHEDULE_CONFLICT", "Resolve newer scheduling requests before reporting delivery");
    }
    if (command.status === "disabled") {
      requireValue(old?.jobId === command.jobId, "SCHEDULE_CONFLICT", "Inspect the exact recorded job before reporting disablement");
    }
  }
  if (old) task.reminderHistory = [...(task.reminderHistory ?? []), structuredClone(old)].slice(-REMINDER_HISTORY_LIMIT);
  const route = old?.delivery ?? { mode: "announce", channel: "whatsapp", accountId: settings.whatsappAccountId, to: settings.sharedGroupId };
  task.reminderReference = { jobId: command.status === "not_required" ? null : command.jobId,
    scheduledAt: command.status === "not_required" ? null : command.scheduledAt, status: command.status,
    delivery: structuredClone(route), observedAt: context.now, reportedBy: context.actor, source: SOURCE,
    ...(command.status === "not_required" ? { reason: command.reason,
      ...(command.jobId ? { previousJobId: command.jobId } : {}),
      ...(command.replacementTaskId ? { replacementTaskId: command.replacementTaskId, replacementVersion: command.expectedReplacementVersion } : {}) } : {}),
    ...(command.status === "delivered" ? { runAt: command.runAt, ...(command.runId ? { runId: command.runId } : {}) } : {}) };
  // An actual scheduling report also covers reminders created before opt-in was
  // introduced. A successful disable report stops future implicit re-creation.
  if (command.status === "scheduled") task.reminderRequested = true;
  if (command.status === "disabled" || command.status === "not_required") task.reminderRequested = false;
  task.version++;
  if (intent) {
    intent.status = `reported_${command.status}`;
    intent.taskVersion = task.version;
    intent.reference = structuredClone(task.reminderReference);
  }
  return { changed: true, task: structuredClone(task), note: "Assistant report saved, not independent scheduler verification. No job, message, due date or completion was changed." };
}

export function reminderSummary(state, task, now) {
  const reference = task.reminderReference, intent = own(state.outbox, task.id);
  let status = "not_recorded";
  if (intent?.status === "pending") status = intent.kind === "disable_reminder" ? "pending_disable" : "pending_schedule";
  else if (reference?.status === "scheduled") {
    const current = expectedTime(task, { timezone: state.timezone });
    status = current !== reference.scheduledAt ? "stale_reference"
      : Date.parse(reference.scheduledAt) > Date.parse(now) ? "scheduled_future" : "scheduled_past_unverified";
  } else if (["disabled", "not_required", "delivered"].includes(reference?.status)) status = reference.status;
  return { status, schedulerVerified: false, evidence: reference ? "assistant_report" : "none",
    note: "Saved reports only; inspect native cron jobs/runs for current execution and delivery. Delivery is not chore completion." };
}
