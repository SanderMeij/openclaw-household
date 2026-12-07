import { authorizeContext, normalizeSender } from "./authorization.js";
import { readNativePolicyConfig } from "./native-policy.js";
import { requireValue } from "./validation.js";

const scheduledSession = /^agent:main:cron:([^:]+)(?::run:[^:]+)?$/u;

// Read the host's authoritative native records, not a second permission store.
// Only the read API is imported; this integration cannot change/run jobs or send.
export async function readNativeJob(jobId, config) {
  const { loadCronStore, resolveCronStorePath } = await import("openclaw/plugin-sdk/cron-store-runtime");
  const snapshot = await loadCronStore(resolveCronStorePath(config.cron?.store));
  return snapshot.jobs.find((job) => job.id === jobId);
}

export function createToolAuthorizer(api, settings, loadJob = readNativeJob) {
  return async (context, signal, toolName) => {
    const run = scheduledSession.exec(context.sessionKey ?? "");
    if (!run) return authorizeContext(api, context, settings, signal);
    requireValue(settings.authoritative && context.agentId === "main"
      && typeof context.assertInvocationCurrent === "function" && context.sessionId,
    "NOT_AUTHORIZED", "An admitted native household job is required");
    context.assertInvocationCurrent();
    requireValue(!signal?.aborted, "CANCELLED", "The tool invocation was cancelled");
    const config = settings.policySource === "local" ? readNativePolicyConfig() : context.getRuntimeConfig?.();
    requireValue(config, "NOT_AUTHORIZED", "Current host policy is unavailable");
    let job;
    try { job = structuredClone(await loadJob(run[1], config)); }
    catch { requireValue(false, "NOT_AUTHORIZED", "Native job provenance is unavailable"); }
    const owner = job?.owner;
    const policy = job?.scheduledToolPolicy;
    const actor = job?.createdActor;
    const creator = normalizeSender(actor?.id);
    const groupKey = `agent:main:whatsapp:group:${settings.sharedGroupId}`;
    const dm = /^agent:main:whatsapp:direct:(\+?[1-9][0-9]{7,14})$/u.exec(owner?.sessionKey ?? "");
    const isGroup = owner?.sessionKey === groupKey;
    const origin = job?.toolsAllowProvenance?.callerOrigin;
    const assertCurrent = () => {
      context.assertInvocationCurrent();
      requireValue(!signal?.aborted, "CANCELLED", "The tool invocation was cancelled");
      requireValue(scheduledSession.exec(context.sessionKey ?? "")?.[1] === job?.id
        && context.agentId === "main" && job?.id === run[1] && job.enabled === true
        && job.agentId === "main" && owner?.agentId === "main"
        && job.payload?.kind === "agentTurn" && job.sessionTarget === "isolated"
        && Array.isArray(job.payload.toolsAllow)
        && job.payload.toolsAllow.some((name) => name === toolName || name === "*")
        && policy?.version === 1 && policy.mode === "account"
        && policy.ownerSessionKey === owner.sessionKey && policy.ownerAccountId === owner.accountId
        && owner.accountId === settings.whatsappAccountId
        && actor?.type === "human" && actor.source === "channel" && creator
        && settings.allowedSenders.includes(creator)
        && job.toolsAllowProvenance?.version === 1
        && job.toolsAllowProvenance.source === "final-executable-surface"
        && origin?.kind === "external" && origin.channel === "whatsapp"
        && (isGroup || dm && normalizeSender(dm[1]) === creator),
      "NOT_AUTHORIZED", "Native job is not delegated by an approved household owner");
    };
    assertCurrent();
    // Keep the real job identity in audit/receipts. The creator is checked as
    // authorizer, never installed as a pretend live WhatsApp requester.
    return authorizeContext(api, context, settings, signal, {
      creator, accountId: owner.accountId, groupId: isGroup ? settings.sharedGroupId : null,
      actor: `native-job:${job.id}`, assertCurrent,
    });
  };
}
