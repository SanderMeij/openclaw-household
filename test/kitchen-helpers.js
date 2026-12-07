import { createKitchenService } from "../src/kitchen-service.js";
import { SETTINGS, authority } from "./helpers.js";

export const KITCHEN_KEY = `kitchen:${SETTINGS.householdId}`;
export const RECIPE = { action: "create", recipeId: "example-soup", title: "Example soup", servings: 2,
  ingredients: [{ id: "water", name: "Water", pantryItemId: null, quantity: 500, unit: "ml", quantityText: null },
    { id: "spice", name: "Example spice", pantryItemId: null, quantity: null, unit: "unspecified", quantityText: "½ tl" }],
  steps: ["Heat the water.", "Add ½ tl spice."], completeness: "complete", notes: "Synthetic test recipe",
  source: { url: "https://recipes.example.test/soup", note: null } };
export const PANTRY = { action: "create", pantryItemId: "example-spice", name: "Example spice", category: "spice", form: "ground" };
export const PRESENT = { availability: "present", quantity: null, unit: "unspecified", quantityText: null };
export const NOW = () => new Date("2026-10-26T12:00:00.000Z");

// Unlike the older single-key fixture, this checks actual household/key isolation.
export function keyedMemoryStore() {
  const values = new Map(), revisions = new Map();
  const stats = { reads: 0, observes: 0, commits: 0, keys: [] };
  const base = { stats,
    async lookup(key) { stats.reads++; stats.keys.push(key); return structuredClone(values.get(key)); },
    async observe(key) { stats.observes++; stats.keys.push(key); return { value: structuredClone(values.get(key)), comparison: String(revisions.get(key) ?? 0) }; },
    async compareAndApply(key, comparison, intent) {
      stats.keys.push(key);
      if (comparison !== String(revisions.get(key) ?? 0)) return { status: "conflict" };
      values.set(key, structuredClone(intent.value)); revisions.set(key, (revisions.get(key) ?? 0) + 1); stats.commits++;
      return { status: "applied" };
    },
    withCurrent({ assertCurrent }) {
      return Object.fromEntries(["lookup", "observe", "compareAndApply"].map((name) => [name, async (...args) => {
        assertCurrent(); const result = await base[name](...args); assertCurrent(); return result;
      }]));
    },
    peek: (key = KITCHEN_KEY) => structuredClone(values.get(key)),
    corrupt(key, value) { values.set(key, structuredClone(value)); revisions.set(key, (revisions.get(key) ?? 0) + 1); },
  };
  return base;
}
export function kitchenSetup(store = keyedMemoryStore()) {
  const actor = authority(); let next = 0;
  const service = createKitchenService(store, SETTINGS, NOW);
  return { store, service, actor, call: (kind, input, callId = `kitchen-${++next}`, as = actor) => service.execute(kind, input, as, callId) };
}
