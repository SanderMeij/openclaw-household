import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import { parseConfig } from "../src/authorization.js";
import { createToolAuthorizer, readNativeJob } from "../src/scheduled-authorization.js";
import { createHouseholdService } from "../src/service.js";
import { emptyState } from "../src/domain.js";
import { SETTINGS, hostConfig, hostContext } from "./helpers.js";

const [stateRoot] = process.argv.slice(2);
assert(stateRoot.startsWith(process.env.HOUSEHOLD_TEST_ROOT + "/"));
mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
process.env.OPENCLAW_STATE_DIR = stateRoot;
process.env.OPENCLAW_HOME = join(stateRoot, "home");
process.env.OPENCLAW_CONFIG_PATH = join(stateRoot, "absent-config.json");
process.env.HOME = join(stateRoot, "home");
const sdkUrl = pathToFileURL(join(process.env.OPENCLAW_PACKAGE_ROOT, "dist/plugin-sdk/cron-store-runtime.js")).href;
// Match the host loader's public SDK alias, without installing dependencies or
// loading plugin code into the serving Gateway.
registerHooks({ resolve(specifier, context, nextResolve) {
  return specifier === "openclaw/plugin-sdk/cron-store-runtime"
    ? { url: sdkUrl, shortCircuit: true } : nextResolve(specifier, context);
} });
const { loadCronStore, saveCronStore, resolveCronStorePath } = await import(sdkUrl);
const { createPluginStateKeyedStore } = await import(pathToFileURL(join(process.env.OPENCLAW_PACKAGE_ROOT, "dist/plugin-sdk/plugin-state-store-runtime.js")));
const config = hostConfig();
const settings = parseConfig({ ...SETTINGS, authoritative: true });
config.plugins.entries["openclaw-household"] = { enabled: true, config: settings };
const owner = { agentId: "main", accountId: "default", sessionKey: `agent:main:whatsapp:group:${settings.sharedGroupId}` };
const job = { id: "isolated-native-job", agentId: "main", enabled: true, owner,
  name: "Isolated provenance regression", createdAtMs: Date.now(), updatedAtMs: Date.now(),
  schedule: { kind: "at", at: "2030-10-25T09:00:00.000Z" },
  sessionTarget: "isolated", wakeMode: "now", state: {}, delivery: { mode: "none" },
  createdActor: { type: "human", source: "channel", id: settings.allowedSenders[0] },
  scheduledToolPolicy: { version: 1, mode: "account", ownerSessionKey: owner.sessionKey, ownerAccountId: "default" },
  toolsAllowProvenance: { version: 1, source: "final-executable-surface", callerOrigin: { kind: "external", channel: "whatsapp" } },
  payload: { kind: "agentTurn", message: "Test fixture only; never run", toolsAllow: ["household_read", "household_shopping"] },
};
const jobPath = resolveCronStorePath();
assert(jobPath.startsWith(stateRoot + "/"));
await saveCronStore(jobPath, { version: 1, jobs: [job] });
assert.deepEqual((await readNativeJob(job.id, config)).createdActor, job.createdActor);
const beforeJobs = await loadCronStore(jobPath);
const context = { ...hostContext(config), agentId: "main", sessionKey: `agent:main:cron:${job.id}:run:isolated-test`,
  requesterSenderId: undefined, senderIsOwner: undefined, messageChannel: "webchat", agentAccountId: undefined, deliveryContext: undefined };
const authorize = createToolAuthorizer({ id: "openclaw-household" }, settings);
const store = createPluginStateKeyedStore("openclaw-household", { namespace: "household-records", retention: "retained", env: { ...process.env } }, () => {});
const initial = await store.observe(`household:${settings.householdId}`);
await store.compareAndApply(`household:${settings.householdId}`, initial.comparison, { operation: "update", action: "set", value: { ...emptyState(settings), operatingMode: "storage" } });
const service = createHouseholdService(store, settings);
const call = async (kind, input, id) => service.execute(kind, input, await authorize(context, undefined, kind === "read" ? "household_read" : "household_shopping"), id);
const item = (await call("shopping", { action: "put", label: "Isolated expired offer", quantity: 1, unit: "count" }, "fixture-put")).entry;
await call("shopping", { action: "remove_item", itemId: item.id, expectedVersion: item.version }, "fixture-cleanup");
const state = await store.lookup(`household:${settings.householdId}`);
assert.equal(state.shopping.items[item.id].status, "removed");
assert.equal(state.audit.at(-1).actor, "native-job:isolated-native-job");
assert.deepEqual(await loadCronStore(jobPath), beforeJobs, "Authentication must never modify native job records");
await saveCronStore(jobPath, { version: 1, jobs: [] });
await assert.rejects(authorize(context, undefined, "household_read"), { code: "NOT_AUTHORIZED" });
process.stdout.write(JSON.stringify({ ok: true, isolatedNativeJob: true, isolatedCleanup: true, jobRecordsUnchangedByAuth: true }) + "\n", () => process.exit(0));
