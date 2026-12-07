import test from "node:test";
import assert from "node:assert/strict";
import { createKitchenService } from "../src/kitchen-service.js";
import { createHouseholdService } from "../src/service.js";
import { emptyKitchenState, validateKitchenState, KITCHEN_LIMITS } from "../src/kitchen-domain.js";
import { SETTINGS, authority } from "./helpers.js";
import { KITCHEN_KEY, RECIPE, PANTRY, PRESENT, NOW, keyedMemoryStore, kitchenSetup } from "./kitchen-helpers.js";

test("kitchen reads do not initialize state, import preferences, or touch other keys", async () => {
  const s = kitchenSetup();
  s.store.corrupt(`household:${SETTINGS.householdId}`, { preferences: { recipe: { value: "Historical text; not a complete recipe" } } });
  const before = s.store.peek(`household:${SETTINGS.householdId}`);
  assert.equal((await s.call("read", {})).recipes, 0);
  assert.deepEqual((await s.call("read", { section: "pantry" })).rows, []);
  assert.equal(s.store.peek(), undefined); assert.equal(s.store.stats.commits, 0);
  assert.deepEqual(s.store.peek(`household:${SETTINGS.householdId}`), before);
  assert(s.store.stats.keys.every((key) => key === KITCHEN_KEY));
});

test("complete recipes retain ordered ingredients, steps, provenance and original fractions", async () => {
  const s = kitchenSetup(); const saved = await s.call("recipe", RECIPE);
  assert.equal(saved.version, 1); assert.equal(saved.recipe, undefined);
  const { recipe } = await s.call("read", { section: "recipes", recipeId: RECIPE.recipeId });
  assert.equal(recipe.servings, 2); assert.equal(recipe.ingredients[1].quantityText, "½ tl");
  assert.equal(recipe.ingredients[1].quantity, null); assert.deepEqual(recipe.steps, RECIPE.steps);
  assert.deepEqual(recipe.source, RECIPE.source); assert.equal(recipe.reportedBy, s.actor.sender);
  assert.equal(recipe.createdAt, NOW().toISOString()); assert.equal(recipe.completeness, "complete");
  assert.equal(s.store.peek().audit[0].operation, "recipe.create");
  assert.equal(Object.hasOwn(Object.values(s.store.peek().receipts)[0].result, "ingredients"), false);
});

test("partial recipes preserve missing servings, ingredients and preparation without inventing them", async () => {
  const s = kitchenSetup(); await s.call("recipe", { action: "create", recipeId: "partial", title: "Unfinished recipe" });
  const { recipe } = await s.call("read", { section: "recipes", recipeId: "partial" });
  assert.equal(recipe.servings, null); assert.equal(recipe.completeness, "partial");
  assert.deepEqual(recipe.ingredients, []); assert.deepEqual(recipe.steps, []);
  await assert.rejects(s.call("recipe", { action: "update", recipeId: "partial", expectedVersion: 1, completeness: "complete" }), { code: "INVALID_INPUT" });
});

test("recipe patches preserve unrequested fields, replace ordered arrays, and clear explicit optional fields", async () => {
  const s = kitchenSetup(); await s.call("recipe", RECIPE);
  await s.call("recipe", { action: "update", recipeId: RECIPE.recipeId, expectedVersion: 1, notes: null, source: null, servings: null });
  const { recipe } = await s.call("read", { section: "recipes", recipeId: RECIPE.recipeId });
  assert.deepEqual(recipe.ingredients, RECIPE.ingredients); assert.deepEqual(recipe.steps, RECIPE.steps);
  assert.equal(recipe.notes, null); assert.equal(recipe.source, null); assert.equal(recipe.servings, null);
  await s.call("recipe", { action: "update", recipeId: RECIPE.recipeId, expectedVersion: 2, steps: ["Replacement step"] });
  assert.deepEqual(s.store.peek().recipes[RECIPE.recipeId].steps, ["Replacement step"]);
});

test("pantry distinguishes unobserved, present with unknown amount, confirmed absent and unknown availability", async () => {
  const s = kitchenSetup(); await s.call("pantry", PANTRY);
  assert.equal(s.store.peek().pantry[PANTRY.pantryItemId].stock, null);
  for (const [version, observation] of [[1, PRESENT], [2, { availability: "absent", quantity: 0, unit: "g", quantityText: null }],
    [3, { availability: "unknown", quantity: null, unit: "unspecified", quantityText: null }]]) {
    await s.call("pantry", { action: "observe", pantryItemId: PANTRY.pantryItemId, expectedVersion: version, stock: observation });
    const current = s.store.peek().pantry[PANTRY.pantryItemId].stock;
    assert.deepEqual(current, { ...observation, observedAt: NOW().toISOString(), reportedBy: s.actor.sender });
  }
});

test("pantry metadata updates preserve stock and distinguish separate forms with the same name", async () => {
  const s = kitchenSetup(); await s.call("pantry", PANTRY);
  await s.call("pantry", { ...PANTRY, pantryItemId: "whole-spice", form: "whole" });
  await s.call("pantry", { action: "observe", pantryItemId: PANTRY.pantryItemId, expectedVersion: 1,
    stock: { ...PRESENT, quantityText: "one partly filled jar" } });
  const before = s.store.peek().pantry[PANTRY.pantryItemId].stock;
  await s.call("pantry", { action: "update", pantryItemId: PANTRY.pantryItemId, expectedVersion: 2, name: "Renamed spice", form: null });
  assert.deepEqual(s.store.peek().pantry[PANTRY.pantryItemId].stock, before);
  assert.equal(s.store.peek().pantry["whole-spice"].stock, null);
});

test("recipe links require pantry ids in this household and cannot imply stock availability", async () => {
  const s = kitchenSetup(); const linked = { ...RECIPE, ingredients: [{ ...RECIPE.ingredients[1], pantryItemId: PANTRY.pantryItemId }] };
  await assert.rejects(s.call("recipe", linked), { code: "FOREIGN_KEY" });
  await s.call("pantry", PANTRY); await s.call("recipe", linked);
  assert.equal(s.store.peek().pantry[PANTRY.pantryItemId].stock, null);
  await assert.rejects(s.call("pantry", { action: "archive", pantryItemId: PANTRY.pantryItemId, expectedVersion: 1 }), { code: "FOREIGN_KEY" });
  await s.call("recipe", { action: "update", recipeId: RECIPE.recipeId, expectedVersion: 1, ingredients: RECIPE.ingredients });
  await s.call("pantry", { action: "archive", pantryItemId: PANTRY.pantryItemId, expectedVersion: 1 });
  await assert.rejects(s.call("recipe", { ...linked, recipeId: "another-recipe" }), { code: "FOREIGN_KEY" });
});

test("archives preserve records and ids; list defaults hide them but explicit reads retain their content", async () => {
  const s = kitchenSetup(); await s.call("recipe", RECIPE);
  await s.call("recipe", { action: "archive", recipeId: RECIPE.recipeId, expectedVersion: 1 });
  assert.equal((await s.call("read", { section: "recipes" })).total, 0);
  assert.equal((await s.call("read", { section: "recipes", includeArchived: true })).total, 1);
  assert.equal((await s.call("read", { section: "recipes", recipeId: RECIPE.recipeId })).recipe.archived, true);
  await assert.rejects(s.call("recipe", RECIPE), { code: "ALREADY_EXISTS" });
  await assert.rejects(s.call("recipe", { action: "update", recipeId: RECIPE.recipeId, expectedVersion: 2, title: "Reused id" }), { code: "ARCHIVED" });
});

test("kitchen edits require current versions and stale writes leave state unchanged", async () => {
  const s = kitchenSetup(); await s.call("recipe", RECIPE);
  await s.call("recipe", { action: "update", recipeId: RECIPE.recipeId, expectedVersion: 1, title: "New title" });
  const before = s.store.peek();
  await assert.rejects(s.call("recipe", { action: "update", recipeId: RECIPE.recipeId, expectedVersion: 1, title: "Stale title" }), { code: "VERSION_CONFLICT" });
  await assert.rejects(s.call("recipe", { action: "archive", recipeId: RECIPE.recipeId }), { code: "INVALID_INPUT" });
  assert.deepEqual(s.store.peek(), before);
});

test("host-call retries are actor/session bound, replay exactly, and reject changed input", async () => {
  const s = kitchenSetup(); const saved = await s.call("recipe", RECIPE, "same-call"); const before = s.store.peek();
  assert.deepEqual(await s.call("recipe", RECIPE, "same-call"), { ...saved, replayed: true });
  assert.deepEqual(s.store.peek(), before);
  await assert.rejects(s.call("recipe", { ...RECIPE, title: "Different" }, "same-call"), { code: "REQUEST_ID_REUSED" });
  const other = authority(SETTINGS.allowedSenders[1]);
  await s.call("recipe", { ...RECIPE, recipeId: "other-owner" }, "same-call", other);
  await s.call("recipe", { ...RECIPE, recipeId: "other-session" }, "same-call", { ...s.actor, sessionId: "another-native-session" });
});

test("concurrent two-member kitchen creates and duplicate calls do not lose records", async () => {
  const s = kitchenSetup(); const second = authority(SETTINGS.allowedSenders[1]);
  await Promise.all(Array.from({ length: 12 }, (_, i) => s.call("pantry", { ...PANTRY, pantryItemId: `spice-${i}` }, `create-${i}`, i % 2 ? s.actor : second)));
  const results = await Promise.all(Array.from({ length: 8 }, () => s.call("recipe", RECIPE, "duplicate")));
  assert.equal(Object.keys(s.store.peek().pantry).length, 12); assert.equal(Object.keys(s.store.peek().recipes).length, 1);
  assert.equal(results.filter((r) => !r.replayed).length, 1);
  const edits = await Promise.allSettled([s.actor, second].map((actor, i) => s.call("pantry", {
    action: "observe", pantryItemId: "spice-0", expectedVersion: 1, stock: { availability: "present", quantity: i + 2, unit: "g", quantityText: null },
  }, `competing-observation-${i}`, actor)));
  assert.equal(edits.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(edits.find((r) => r.status === "rejected").reason.code, "VERSION_CONFLICT");
});

test("recipe-link creation racing pantry archive cannot commit a dangling active reference", async () => {
  const s = kitchenSetup(); await s.call("pantry", PANTRY);
  const recipe = { ...RECIPE, ingredients: [{ ...RECIPE.ingredients[0], pantryItemId: PANTRY.pantryItemId }] };
  const results = await Promise.allSettled([s.call("recipe", recipe), s.call("pantry", { action: "archive", pantryItemId: PANTRY.pantryItemId, expectedVersion: 1 })]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.code, "FOREIGN_KEY");
});

test("kitchen reads filter and paginate; recipe lists are summaries rather than full instruction dumps", async () => {
  const s = kitchenSetup();
  await s.call("recipe", RECIPE); await s.call("recipe", { ...RECIPE, recipeId: "second-soup", title: "Second soup" });
  const first = await s.call("read", { section: "recipes", query: "SOUP", limit: 1 });
  assert.equal(first.total, 2); assert.equal(first.hasMore, true); assert.equal(first.rows[0].steps, undefined); assert.equal(first.rows[0].stepCount, 2);
  assert.equal((await s.call("read", { section: "recipes", offset: 1, limit: 1 })).hasMore, false);
  await s.call("pantry", PANTRY);
  assert.equal((await s.call("read", { section: "pantry", category: "spice", availability: "unknown" })).total, 1);
  assert.equal((await s.call("read", { section: "pantry", availability: "present" })).total, 0);
  assert.equal((await s.call("read", { section: "audit", limit: 1 })).rows.length, 1);
  await assert.rejects(s.call("read", { section: "recipes", recipeId: "missing" }), { code: "NOT_FOUND" });
});

test("invalid kitchen commands, prototype ids, authority fields and unsupported actions fail before mutation", async () => {
  const s = kitchenSetup();
  for (const [kind, input] of [
    ["recipe", { ...RECIPE, recipeId: "constructor" }], ["recipe", { ...RECIPE, actor: "forged" }],
    ["recipe", { ...RECIPE, path: "/private/example" }], ["recipe", { ...RECIPE, ingredients: [RECIPE.ingredients[0], RECIPE.ingredients[0]] }],
    ["recipe", { ...RECIPE, servings: 1.5 }], ["recipe", { ...RECIPE, source: { url: "file:///example", note: null } }],
    ["recipe", { ...RECIPE, source: { url: "https://user:password@example.test/", note: null } }],
    ["recipe", { ...RECIPE, source: { url: null, note: null } }], ["recipe", { ...RECIPE, steps: ["Invalid\u0000step"] }],
    ["recipe", { ...RECIPE, steps: [] }], ["recipe", { ...RECIPE, action: "cook" }], ["pantry", { ...PANTRY, stock: PRESENT }],
    ["pantry", { ...PANTRY, observedAt: NOW().toISOString() }], ["read", { section: "recipes", category: "spice" }],
    ["read", { section: "recipes", recipeId: "example-soup", query: "soup" }], ["read", { section: "audit", pantryItemId: "example-spice" }],
    ["read", { limit: 51 }], ["read", { offset: -1 }], ["read", { includeArchived: "true" }], ["read", { section: "files" }],
    ["read", { section: null }], ["read", { offset: null }], ["read", { limit: null }], ["read", { includeArchived: null }],
  ]) await assert.rejects(s.call(kind, input), { code: "INVALID_INPUT" });
  assert.equal(s.store.stats.commits, 0); assert.equal(s.store.stats.observes, 0);
});

test("fractions/ranges cannot masquerade as base quantities, and stock states cannot contradict amounts", async () => {
  const s = kitchenSetup(); await s.call("pantry", PANTRY);
  for (const stock of [
    { ...PRESENT, quantity: 0 }, { ...PRESENT, quantity: 1.5, unit: "g" }, { ...PRESENT, quantity: 10, unit: "unspecified" },
    { ...PRESENT, quantity: null, unit: "g" }, { ...PRESENT, quantity: 10, unit: "g", quantityText: "½ jar" },
    { availability: "absent", quantity: 5, unit: "g", quantityText: null },
    { availability: "unknown", quantity: 0, unit: "g", quantityText: null },
    { ...PRESENT, reportedBy: "forged" }, { ...PRESENT, expiresOn: "2027-01-01" },
  ]) await assert.rejects(s.call("pantry", { action: "observe", pantryItemId: PANTRY.pantryItemId, expectedVersion: 1, stock }), { code: "INVALID_INPUT" });
  assert.equal(s.store.peek().pantry[PANTRY.pantryItemId].stock, null);
});

test("kitchen operations never mutate shopping, preferences, task/reminder state or another household", async () => {
  const s = kitchenSetup(); const household = createHouseholdService(s.store, SETTINGS, NOW);
  await household.execute("preferences", { key: "recipes", value: "Preserve historical recipe notes" }, s.actor, "preference");
  await household.execute("shopping", { action: "put", label: "Example item", quantity: 1, unit: "count" }, s.actor, "shopping");
  const before = s.store.peek(`household:${SETTINGS.householdId}`);
  await s.call("pantry", PANTRY); await s.call("recipe", RECIPE);
  await s.call("pantry", { action: "observe", pantryItemId: PANTRY.pantryItemId, expectedVersion: 1, stock: PRESENT });
  assert.deepEqual(s.store.peek(`household:${SETTINGS.householdId}`), before);
  const other = createKitchenService(s.store, { ...SETTINGS, householdId: "other-household" }, NOW);
  assert.equal((await other.execute("read", {}, s.actor, "read-other")).recipes, 0);
  assert.equal(s.store.peek("kitchen:other-household"), undefined);
  assert.equal((await createKitchenService(s.store, SETTINGS, NOW).execute("read", {}, s.actor, "reopen")).recipes, 1);
});

test("capacity failures preserve records and recipe/pantry limits include archived ids", async () => {
  const s = kitchenSetup(); await s.call("pantry", PANTRY);
  const initial = s.store.peek(), template = initial.pantry[PANTRY.pantryItemId];
  const full = structuredClone(initial); full.pantry = Object.fromEntries(Array.from({ length: KITCHEN_LIMITS.pantry }, (_, i) => [`p-${i}`, { ...template, id: `p-${i}` }]));
  s.store.corrupt(KITCHEN_KEY, full);
  await assert.rejects(s.call("pantry", { ...PANTRY, pantryItemId: "one-too-many" }), { code: "CAPACITY" });
  assert.deepEqual(s.store.peek(), full);
  s.store.corrupt(KITCHEN_KEY, emptyKitchenState(SETTINGS));
  await s.call("recipe", RECIPE);
  const recipeFull = s.store.peek(), recipeTemplate = recipeFull.recipes[RECIPE.recipeId];
  recipeFull.recipes = Object.fromEntries(Array.from({ length: KITCHEN_LIMITS.recipes }, (_, i) => [`r-${i}`, { ...recipeTemplate, id: `r-${i}`, archived: true }]));
  s.store.corrupt(KITCHEN_KEY, recipeFull);
  await assert.rejects(s.call("recipe", { ...RECIPE, recipeId: "another-recipe" }), { code: "CAPACITY" });
  assert.deepEqual(s.store.peek(), recipeFull);
  s.store.corrupt(KITCHEN_KEY, emptyKitchenState(SETTINGS));
  const big = { ...RECIPE, steps: Array.from({ length: 100 }, () => "x".repeat(2000)) };
  for (let i = 0; i < 3; i++) await s.call("recipe", { ...big, recipeId: `big-${i}` });
  const before = s.store.peek();
  await assert.rejects(s.call("recipe", { ...big, recipeId: "too-big" }), { code: "CAPACITY" });
  assert.deepEqual(s.store.peek(), before);
});

test("kitchen receipts and audit are bounded without discarding recipe or pantry data", async () => {
  const s = kitchenSetup(); await s.call("pantry", PANTRY);
  for (let i = 0; i < 205; i++) await s.call("pantry", { action: "update", pantryItemId: PANTRY.pantryItemId, expectedVersion: i + 1, form: `form ${i}` });
  const state = s.store.peek(); assert.equal(Object.keys(state.receipts).length, KITCHEN_LIMITS.receipts);
  assert.equal(state.audit.length, KITCHEN_LIMITS.audit); assert.equal(Object.keys(state.pantry).length, 1);
  assert.equal(state.pantry[PANTRY.pantryItemId].version, 206);
});

test("corrupt saved kitchen data fails closed, including bad references, receipts and stock", async () => {
  const s = kitchenSetup(); await s.call("recipe", RECIPE); await s.call("pantry", PANTRY);
  const original = s.store.peek();
  for (const mutate of [
    state => { state.schemaVersion = 2; }, state => { state.householdId = "other"; }, state => { state.recipes[RECIPE.recipeId].version = 0; },
    state => { state.recipes[RECIPE.recipeId].ingredients[0].pantryItemId = "missing"; }, state => { state.recipes[RECIPE.recipeId].steps = []; },
    state => { state.pantry[PANTRY.pantryItemId].stock = { ...PRESENT, observedAt: "invalid", reportedBy: "example" }; },
    state => { state.audit[0].actor = null; }, state => { Object.values(state.receipts)[0].result.version = 0; },
    state => { state.pantry = []; }, state => { state.recipes[RECIPE.recipeId].unexpected = true; },
    state => { state.recipes[RECIPE.recipeId].ingredients[0].pantryItemId = PANTRY.pantryItemId; state.pantry[PANTRY.pantryItemId].archived = true; },
  ]) {
    const broken = structuredClone(original); mutate(broken); s.store.corrupt(KITCHEN_KEY, broken);
    await assert.rejects(s.call("read", {}), { code: "STATE_INVALID" });
    await assert.rejects(s.call("pantry", { ...PANTRY, pantryItemId: "new" }), { code: "STATE_INVALID" });
    assert.deepEqual(s.store.peek(), broken);
  }
  assert.equal(validateKitchenState(original, SETTINGS), original);
});

test("revoked authority prevents access, disclosure and commits, including in-flight writes", async () => {
  const s = kitchenSetup(); const observe = s.store.observe;
  s.store.observe = async (...args) => { const result = await observe(...args); s.actor.revoke(); return result; };
  await assert.rejects(s.call("pantry", PANTRY), /revoked/u); assert.equal(s.store.stats.commits, 0);
  const read = kitchenSetup(); const lookup = read.store.lookup;
  read.store.lookup = async (...args) => { const result = await lookup(...args); read.actor.revoke(); return result; };
  await assert.rejects(read.call("read", {}), /revoked/u);
  const pre = kitchenSetup(); pre.actor.revoke(); await assert.rejects(pre.call("read", {}), /revoked/u); assert.equal(pre.store.stats.reads, 0);
});

test("storage exceptions, unknown write outcomes, missing capabilities and invalid clocks never trigger blind retry", async () => {
  const s = kitchenSetup(); let attempts = 0;
  s.store.compareAndApply = async () => { attempts++; throw new Error("unknown outcome"); };
  await assert.rejects(s.call("pantry", PANTRY), /unknown outcome/u); assert.equal(attempts, 1);
  s.store.compareAndApply = async () => ({ status: "unknown" });
  await assert.rejects(s.call("pantry", PANTRY), { code: "STORAGE_ERROR" });
  s.store.compareAndApply = async () => ({ status: "conflict" });
  await assert.rejects(s.call("pantry", PANTRY), { code: "CONTENTION" });
  assert.throws(() => createKitchenService({}, SETTINGS), { code: "HOST_UNSUPPORTED" });
  const invalidClock = createKitchenService(keyedMemoryStore(), SETTINGS, () => new Date("invalid"));
  await assert.rejects(invalidClock.execute("pantry", PANTRY, authority(), "bad-clock"), { code: "INVALID_CLOCK" });
});
