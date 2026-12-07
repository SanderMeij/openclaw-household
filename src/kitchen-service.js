import { HouseholdError, requireValue, text } from "./validation.js";
import { fingerprint } from "./domain.js";
import { emptyKitchenState, validateKitchenState, validateKitchenCommand, reduceKitchen, readKitchen, KITCHEN_LIMITS } from "./kitchen-domain.js";

export function createKitchenService(baseStore, settings, clock = () => new Date()) {
  for (const method of ["withCurrent", "observe", "compareAndApply", "lookup"]) {
    requireValue(typeof baseStore[method] === "function", "HOST_UNSUPPORTED", `Required OpenClaw storage capability missing: ${method}`);
  }
  const key = `kitchen:${settings.householdId}`;
  return { async execute(kind, input, authority, callId) {
    authority.assertRead();
    const command = validateKitchenCommand(kind, input);
    const assertion = kind === "read" ? authority.assertRead : authority.assertWrite;
    assertion();
    const store = baseStore.withCurrent({ assertCurrent: assertion });
    if (kind === "read") {
      const value = await store.lookup(key);
      assertion();
      return readKitchen(value === undefined ? emptyKitchenState(settings) : validateKitchenState(value, settings), command);
    }
    const now = clock();
    requireValue(now instanceof Date && Number.isFinite(now.valueOf()), "INVALID_CLOCK", "Clock is invalid");
    const context = { actor: authority.sender, now: now.toISOString() };
    const requestId = fingerprint({ actor: context.actor, session: authority.sessionId, callId: text(callId, "Tool call id", 256) });
    const requestFingerprint = fingerprint({ kind, command });
    for (let attempt = 0; attempt < 64; attempt++) {
      assertion();
      const observation = await store.observe(key);
      const original = observation.value === undefined ? emptyKitchenState(settings) : validateKitchenState(observation.value, settings);
      const receipt = Object.hasOwn(original.receipts, requestId) ? original.receipts[requestId] : undefined;
      if (receipt) {
        requireValue(receipt.fingerprint === requestFingerprint, "REQUEST_ID_REUSED", "The same tool call id cannot be reused for a different kitchen change");
        assertion();
        return { ...structuredClone(receipt.result), replayed: true };
      }
      const next = structuredClone(original);
      const result = reduceKitchen(next, kind, command, context);
      next.revision++;
      const reply = { ...result, revision: next.revision, replayed: false };
      next.audit.push({ at: context.now, actor: context.actor, operation: `${kind}.${command.action}`, entity: command.id, revision: next.revision });
      next.audit = next.audit.slice(-KITCHEN_LIMITS.audit);
      next.receipts[requestId] = { fingerprint: requestFingerprint, result: reply };
      for (const expired of Object.keys(next.receipts).slice(0, Math.max(0, Object.keys(next.receipts).length - KITCHEN_LIMITS.receipts))) delete next.receipts[expired];
      requireValue(Buffer.byteLength(JSON.stringify(next)) <= KITCHEN_LIMITS.bytes, "CAPACITY", "Kitchen storage is full; never drop existing recipes or inventory to make room");
      validateKitchenState(next, settings);
      const committed = await store.compareAndApply(key, observation.comparison, { operation: "update", action: "set", value: next });
      if (committed.status === "applied") { assertion(); return reply; }
      requireValue(committed.status === "conflict", "STORAGE_ERROR", "Unexpected kitchen storage result");
      // Retry only explicit CAS conflicts, never an unknown write outcome.
    }
    throw new HouseholdError("CONTENTION", "Too many concurrent kitchen changes; read current state and try again");
  } };
}
