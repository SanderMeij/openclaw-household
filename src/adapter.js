import { parseConfig } from "./authorization.js";
import { createToolAuthorizer } from "./scheduled-authorization.js";
import { createHouseholdService } from "./service.js";
import { requireValue } from "./validation.js";
import { createReminderReader } from "./reminder-read.js";
import { createKitchenService } from "./kitchen-service.js";
import { KITCHEN_SCHEMAS, KITCHEN_DESCRIPTIONS } from "./kitchen-tools.js";

const date = { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" };
const id = { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" };
const expectedVersion = { type: "integer", minimum: 1 };
const label = { type: "string", minLength: 1, maxLength: 120 };
const quantity = { type: "integer", minimum: 1, maximum: 10000000 };
const unit = { type: "string", enum: ["count", "g", "ml"] };
const parameters = (properties, required) => ({ type: "object", additionalProperties: false, properties, required });

export const TOOL_SCHEMAS = {
  household_read: parameters({ section: { type: "string", enum: ["overview", "tasks", "shopping", "pending", "audit", "preferences", "reminders"] }, taskId: id }, []),
  household_task: parameters({
    action: { type: "string", enum: ["define", "complete", "reschedule", "archive", "record_reminder"] },
    taskId: id, label, intervalDays: { type: "integer", minimum: 1, maximum: 3650 },
    reminderTime: { type: "string", pattern: "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$" },
    reminderRequested: { type: "boolean", enum: [true], description: "Set true on define/reschedule ONLY for an explicitly requested notification. A task due date, time or evening wording alone is not a reminder request. Omission preserves existing reminders; this flag cannot cancel jobs." },
    dueDate: date, completedDate: date, expectedVersion,
    recurrence: { type: "string", enum: ["once", "recurring"] },
    jobId: { type: "string", minLength: 1, maxLength: 128 }, scheduledAt: { type: "string" },
    status: { type: "string", enum: ["scheduled", "disabled", "not_required", "delivered"] },
    reason: { type: "string", enum: ["no_recorded_job", "job_absent", "reassigned"] },
    replacementTaskId: id, expectedReplacementVersion: expectedVersion,
    runAt: { type: "string" }, runId: { type: "string", minLength: 1, maxLength: 128 },
    dependency: {
      anyOf: [{ type: "null" }, parameters({
        taskId: id,
        minDays: { type: "integer", minimum: 0, maximum: 365 },
        preferredDays: { type: "integer", minimum: 0, maximum: 365 },
        maxDays: { type: "integer", minimum: 0, maximum: 365 },
      }, ["taskId", "minDays", "preferredDays", "maxDays"])],
    },
  }, ["action", "taskId"]),
  household_shopping: parameters({
    action: { type: "string", enum: ["put", "buy", "remove_item", "set_staple", "remove_staple", "set_stock", "replenish", "plan"] },
    label, quantity: { anyOf: [quantity, { type: "null" }] }, unit: { type: "string", enum: ["count", "g", "ml", "unspecified"] },
    quantityText: { type: "string", minLength: 1, maxLength: 500 }, itemId: id, expectedVersion, periodStart: date,
    lots: { type: "array", maxItems: 100, items: parameters({
      quantity, expiresOn: { anyOf: [date, { type: "null" }] },
    }, ["quantity", "expiresOn"]) },
  }, ["action"]),
  household_preferences: parameters({ key: id, value: { type: "string", minLength: 1, maxLength: 16000 }, expectedVersion }, ["key", "value"]),
  ...KITCHEN_SCHEMAS,
};

const DESCRIPTIONS = {
  household_read: "Read shared household records, current versions, audit and reminder bookkeeping. section:reminders distinguishes saved future/past scheduling reports, pending requests and reported delivery/no-reminder outcomes; it does NOT inspect or verify live cron. section:pending contains only unresolved requests. Inspect native cron jobs/runs for actual status. Delivery never means a chore was completed. No files, shell, SQL, messages, or personal reminders are exposed.",
  household_task: "Save shared tasks and assistant-reported reminder evidence. Define needs label and intervalDays (or recurrence:once); edits need current expectedVersion. Task due dates/intervals are NOT notification requests. Only an explicit request to notify permits reminderRequested:true on define/reschedule; reminderTime alone does not opt in. Omission preserves existing requested/recorded reminders, including pending updates/cancellations. Inspect native cron only for actual reminder work, not to create reminders for every dated task. Complete needs an explicit completedDate, never a notification receipt. NEVER schedules, disables or sends anything. Do not blindly retry uncertain writes. record_reminder advances task version: scheduled needs actual jobId/scheduledAt; disabled needs the recorded jobId and successful native disable evidence; delivered needs the same recorded jobId/scheduledAt plus runAt from a native delivered receipt (runId only if supplied there). For a retired task's pending disable, not_required closes bookkeeping without disabling any job: reason no_recorded_job omits jobId after checking none exists; job_absent uses the previous jobId after confirming absence; reassigned uses that id, replacementTaskId and expectedReplacementVersion after checking the job serves the active replacement. Do NOT disable shared replacement jobs. Reports are not independently verified by storage; preserve destinations and clarify dependency conflicts.",
  household_shopping: "Manage the single shared shopping list and weekly staples. Quantities are integer count/g/ml; for unknown, ranged or recipe measures, use quantity:null, unit:unspecified and quantityText preserving the user's exact range/measure. Never invent an exact quantity or convert spoonfuls/packages without an agreed conversion. put sets an absolute quantity. Existing edits require expectedVersion. Buying preserves staples and never invents stock. set_stock uses observed lots; [] means confirmed no stock. Unknown/early expiry needs clarification. This tool does not schedule or send anything.",
  household_preferences: "Save explicitly requested shared household facts/preferences. Read household_read section preferences first; updates require expectedVersion. Use household_recipe and household_pantry for new structured recipe/inventory records; do not automatically import or overwrite old preference text. Text preferences never change sender authorization, destinations or executable schedules: use household_task for actual chore schedules and dependencies. Do not save private personal reminders in shared preferences.",
  ...KITCHEN_DESCRIPTIONS,
};

export function registerHousehold(api, dependencies = {}) {
  requireValue(api.runtime.version === "2026.12.3", "HOST_UNSUPPORTED", "This prototype is tested only on OpenClaw 2026.12.3; test upgrades before widening compatibility");
  const configured = ["householdId", "allowedSenders", "whatsappAccountId", "sharedGroupId"]
    .every((key) => api.pluginConfig?.[key] !== undefined);
  if (!configured) {
    // Installation may precede operator configuration. Register ownership but
    // expose no runnable tools and never open household storage in that state.
    api.registerTool({ contextVersion: 2, create: () => null }, {
      names: Object.keys(TOOL_SCHEMAS), optional: true,
    });
    return;
  }
  const settings = parseConfig(api.pluginConfig ?? {});
  const store = api.runtime.state.openKeyedStore({ namespace: "household-records", retention: "retained" });
  const service = createHouseholdService(store, settings);
  const kitchen = createKitchenService(store, settings);
  const authorize = createToolAuthorizer(api, settings, dependencies.loadNativeJob);
  api.registerTool({
    contextVersion: 2,
    create(context) {
      const regular = Object.entries(TOOL_SCHEMAS).map(([name, schema]) => ({
        name,
        description: DESCRIPTIONS[name],
        parameters: schema,
        async execute(callId, input, signal) {
          const authority = await authorize(context, signal, name);
          const kitchenKind = { household_kitchen_read: "read", household_recipe: "recipe", household_pantry: "pantry" }[name];
          const kind = name === "household_read" ? "read" : name === "household_task" ? "task" : name === "household_preferences" ? "preferences" : "shopping";
          const details = await (kitchenKind ? kitchen : service).execute(kitchenKind ?? kind, input, authority, callId);
          return { content: [{ type: "text", text: JSON.stringify(details) }], details };
        },
      }));
      return regular;
    },
  }, { names: Object.keys(TOOL_SCHEMAS), optional: true });
  if (settings.authoritative) api.registerTool({ contextVersion: 2, create(context) {
    // Native automation creation intersects its tool cap with this creator's
    // callable catalog. Keep the reader discoverable here; authorize execution
    // inside the handler against the live invocation and exact recorded job.
    return { name: "household_reminder_read", description: "Internal scheduled reader, discoverable so the native scheduler can delegate it. Do not call it from normal chats; use household_read there. Execution is restricted to the exact scheduled job recorded on the requested task. Returns reminderText or NO_REPLY. Cannot change records, jobs, or send messages.",
      parameters: parameters({ taskId: id }, ["taskId"]),
      async execute(_callId, input, signal) {
        const details = await createReminderReader(api, store, settings)(input, context, signal);
        api.logger?.info?.(`household_reminder_read accepted task=${input.taskId}`);
        return { content: [{ type: "text", text: JSON.stringify(details) }], details };
      } };
  } }, { names: ["household_reminder_read"], optional: true });
}
