import { HouseholdError, requireValue, localDate, text } from "./validation.js";
import { emptyState, validateState, validateCommand, reduce, readSection, shoppingPlan, fingerprint, LIMITS } from "./domain.js";

export function createHouseholdService(baseStore, settings, clock = () => new Date()) {
  for (const method of ["withCurrent", "observe", "compareAndApply", "lookup"]) {
    requireValue(typeof baseStore[method] === "function", "HOST_UNSUPPORTED", `Required OpenClaw storage capability missing: ${method}`);
  }
  const key = `household:${settings.householdId}`;
  return {
    async execute(kind, input, authority, callId) {
      authority.assertRead();
      const command = validateCommand(kind, input);
      const reading = kind === "read" || (kind === "shopping" && command.action === "plan");
      const assertion = reading ? authority.assertRead : authority.assertWrite;
      assertion();
      const now = clock();
      requireValue(now instanceof Date && Number.isFinite(now.valueOf()), "INVALID_CLOCK", "Clock is invalid");
      const store = baseStore.withCurrent({ assertCurrent: assertion });
      if (reading) {
        const value = await store.lookup(key);
        assertion();
        const state = value === undefined ? emptyState(settings) : validateState(value, settings);
        requireValue(!settings.authoritative || state.operatingMode === "storage", "CUTOVER_NOT_ACTIVE", "Household storage is not ready for live use");
        return kind === "read" ? readSection(state, command, now.toISOString()) : shoppingPlan(state, command.periodStart, localDate(now, settings.timezone));
      }
      const context = { actor: authority.sender, now: now.toISOString(), today: localDate(now, settings.timezone) };
      // Tool call identity is host-supplied, never accepted from tool arguments.
      const requestId = fingerprint({ actor: authority.sender, session: authority.sessionId, callId: text(callId, "Tool call id", 256) });
      const requestFingerprint = fingerprint({ kind, command });
      for (let attempt = 0; attempt < 64; attempt++) {
        assertion();
        const observation = await store.observe(key);
        const original = observation.value === undefined ? emptyState(settings) : validateState(observation.value, settings);
        requireValue(!settings.authoritative || original.operatingMode === "storage", "CUTOVER_NOT_ACTIVE", "Household storage is not ready for live use");
        const receipt = Object.hasOwn(original.receipts, requestId) ? original.receipts[requestId] : undefined;
        if (receipt) {
          requireValue(receipt.fingerprint === requestFingerprint, "REQUEST_ID_REUSED", "The same tool call id cannot be reused for a different change");
          assertion();
          return { ...structuredClone(receipt.result), replayed: true };
        }
        const next = structuredClone(original);
        const result = reduce(next, kind, command, settings, context);
        next.revision++;
        const reply = { ...result, revision: next.revision, replayed: false, schedulingWorkerEnabled: false };
        if (result.changed) {
          next.audit.push({ at: context.now, actor: context.actor, operation: `${kind}.${command.action ?? "set"}`, entity: command.taskId ?? command.itemId ?? command.key ?? result.entry?.id ?? null, revision: next.revision });
          next.audit = next.audit.slice(-LIMITS.audit);
        }
        // Bounded recent-call receipts are an explicit retry window, not the
        // source of task truth. Natural operation idempotence and stable task
        // declaration keys remain after an old receipt ages out.
        next.receipts[requestId] = { fingerprint: requestFingerprint, result: reply };
        const receipts = Object.keys(next.receipts);
        for (const expired of receipts.slice(0, Math.max(0, receipts.length - LIMITS.receipts))) delete next.receipts[expired];
        requireValue(Buffer.byteLength(JSON.stringify(next), "utf8") <= LIMITS.bytes,
          "CAPACITY", "Household record is approaching the storage limit; archive deliberately rather than dropping task data");
        const committed = await store.compareAndApply(key, observation.comparison, { operation: "update", action: "set", value: next });
        if (committed.status === "applied") {
          assertion();
          return reply;
        }
        requireValue(committed.status === "conflict", "STORAGE_ERROR", "Unexpected storage result");
        // Retry only an explicit stale-data conflict. Recompute a pure decision
        // from fresh state; clocks, actor identity and request IDs stay fixed.
      }
      throw new HouseholdError("CONTENTION", "Too many concurrent changes; read current state and try again");
    },
  };
}
