import { HouseholdError, requireValue, exactKeys, object, text, identifier, integer, unit, own, expectVersion } from "./validation.js";

export const KITCHEN_LIMITS = Object.freeze({ recipes: 100, pantry: 300, ingredients: 100, steps: 100, receipts: 128, audit: 200, bytes: 768 * 1024 });
const recipeFields = ["title", "servings", "ingredients", "steps", "notes", "source", "completeness"];
const pantryFields = ["name", "category", "form"];
const choice = (value, options, label) => {
  requireValue(options.includes(value), "INVALID_INPUT", `Invalid ${label}`);
  return value;
};
// Preserve fractions and original measures rather than NFKC-normalizing them.
function literal(value, label, max) {
  requireValue(typeof value === "string" && value.trim().length > 0 && value.length <= max
    && !/[\u0000-\u001f\u007f]/u.test(value), "INVALID_INPUT", `Invalid ${label}`);
  return value.trim();
}
const nullableText = (value, label, max) => value === null ? null : literal(value, label, max);
function measure(value, minimum = 1) {
  const quantityText = nullableText(value.quantityText, "original measure", 500);
  if (value.quantity === null) {
    requireValue(value.unit === "unspecified", "INVALID_INPUT", "Unknown quantities must use unit unspecified");
    return { quantity: null, unit: "unspecified", quantityText };
  }
  requireValue(value.unit !== "unspecified" && quantityText === null, "INVALID_INPUT", "Normalized quantities need a base unit and no original measure");
  return { quantity: integer(value.quantity, "Quantity", minimum, 10_000_000), unit: unit(value.unit), quantityText: null };
}
function ingredient(value) {
  exactKeys(value, ["id", "name", "pantryItemId", "quantity", "unit", "quantityText"]);
  return { id: identifier(value.id, "Ingredient id"), name: text(value.name, "Ingredient name"),
    pantryItemId: value.pantryItemId === null ? null : identifier(value.pantryItemId, "Pantry item id"), ...measure(value) };
}
function source(value) {
  if (value === null) return null;
  exactKeys(value, ["url", "note"]);
  const result = { url: null, note: nullableText(value.note, "Source note", 1000) };
  if (value.url !== null) {
    requireValue(typeof value.url === "string" && value.url.length <= 2048 && !/[\s\u0000-\u001f\u007f]/u.test(value.url), "INVALID_INPUT", "Invalid source URL");
    let parsed;
    try { parsed = new URL(value.url); } catch { throw new HouseholdError("INVALID_INPUT", "Invalid source URL"); }
    requireValue(["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password, "INVALID_INPUT", "Use an HTTP(S) source without embedded credentials");
    result.url = value.url;
  }
  requireValue(result.url !== null || result.note !== null, "INVALID_INPUT", "Supply a source URL or note, or null");
  return result;
}
function recipePatch(value) {
  const result = {};
  for (const key of recipeFields.filter((key) => Object.hasOwn(value, key))) {
    switch (key) {
      case "title": result.title = text(value.title, "Recipe title"); break;
      case "servings": result.servings = value.servings === null ? null : integer(value.servings, "Servings", 1, 1000); break;
      case "ingredients":
        requireValue(Array.isArray(value.ingredients) && value.ingredients.length <= KITCHEN_LIMITS.ingredients, "INVALID_INPUT", "Too many or invalid ingredients");
        result.ingredients = value.ingredients.map(ingredient);
        requireValue(new Set(result.ingredients.map((row) => row.id)).size === result.ingredients.length, "INVALID_INPUT", "Ingredient ids must be unique within a recipe");
        break;
      case "steps":
        requireValue(Array.isArray(value.steps) && value.steps.length <= KITCHEN_LIMITS.steps, "INVALID_INPUT", "Too many or invalid steps");
        result.steps = value.steps.map((step) => literal(step, "Preparation step", 2000)); break;
      case "notes": result.notes = nullableText(value.notes, "Recipe notes", 4000); break;
      case "source": result.source = source(value.source); break;
      case "completeness": result.completeness = choice(value.completeness, ["partial", "complete"], "recipe completeness"); break;
    }
  }
  return result;
}
function pantryPatch(value) {
  const result = {};
  if (Object.hasOwn(value, "name")) result.name = text(value.name, "Pantry item name");
  if (Object.hasOwn(value, "category")) result.category = choice(value.category, ["herb", "spice", "other"], "pantry category");
  if (Object.hasOwn(value, "form")) result.form = nullableText(value.form, "Pantry form", 120);
  return result;
}
function stock(value) {
  exactKeys(value, ["availability", "quantity", "unit", "quantityText"]);
  const availability = choice(value.availability, ["present", "absent", "unknown"], "availability");
  const amount = measure(value, availability === "present" ? 1 : 0);
  requireValue(availability !== "absent" || amount.quantity === 0 || (amount.quantity === null && amount.quantityText === null),
    "INVALID_INPUT", "Absent stock cannot have a positive or unnormalized amount");
  requireValue(availability !== "unknown" || (amount.quantity === null && amount.quantityText === null),
    "INVALID_INPUT", "Unknown stock cannot claim an amount");
  return { availability, ...amount };
}

export function validateKitchenCommand(kind, input) {
  object(input);
  if (kind === "read") {
    exactKeys(input, ["section", "recipeId", "pantryItemId", "query", "category", "availability", "includeArchived", "offset", "limit"]);
    const section = choice(input.section === undefined ? "overview" : input.section, ["overview", "recipes", "pantry", "audit"], "kitchen section");
    const result = { section, offset: integer(input.offset === undefined ? 0 : input.offset, "Offset", 0, 10000),
      limit: integer(input.limit === undefined ? 20 : input.limit, "Limit", 1, 50), includeArchived: input.includeArchived === undefined ? false : input.includeArchived };
    requireValue(typeof result.includeArchived === "boolean", "INVALID_INPUT", "includeArchived must be boolean");
    for (const key of ["recipeId", "pantryItemId"]) if (Object.hasOwn(input, key)) result[key] = identifier(input[key]);
    if (Object.hasOwn(input, "query")) result.query = text(input.query, "Search text");
    if (Object.hasOwn(input, "category")) result.category = choice(input.category, ["herb", "spice", "other"], "category");
    if (Object.hasOwn(input, "availability")) result.availability = choice(input.availability, ["present", "absent", "unknown"], "availability");
    requireValue((result.recipeId === undefined || section === "recipes") && (result.pantryItemId === undefined || section === "pantry")
      && (result.category === undefined && result.availability === undefined || section === "pantry")
      && (result.query === undefined || ["recipes", "pantry"].includes(section)), "INVALID_INPUT", "Filter does not apply to this section");
    requireValue(!(result.recipeId || result.pantryItemId) || !["query", "category", "availability", "includeArchived", "offset", "limit"].some((key) => Object.hasOwn(input, key)),
      "INVALID_INPUT", "Read an exact id without list filters");
    return result;
  }
  requireValue(["recipe", "pantry"].includes(kind), "INVALID_INPUT", "Unknown kitchen operation");
  const action = choice(input.action, kind === "recipe" ? ["create", "update", "archive"] : ["create", "update", "observe", "archive"], "kitchen action");
  const idKey = kind === "recipe" ? "recipeId" : "pantryItemId";
  const fields = action === "archive" ? [] : action === "observe" ? ["stock"] : kind === "recipe" ? recipeFields : pantryFields;
  exactKeys(input, ["action", idKey, ...(action === "create" ? [] : ["expectedVersion"]), ...fields]);
  const command = { action, id: identifier(input[idKey]) };
  if (action !== "create") command.expectedVersion = integer(input.expectedVersion, "Expected version", 1, 1_000_000_000);
  if (action === "archive") return command;
  if (action === "observe") return { ...command, stock: stock(input.stock) };
  const patch = kind === "recipe" ? recipePatch(input) : pantryPatch(input);
  if (action === "create") {
    requireValue(kind === "recipe" ? patch.title !== undefined : patch.name !== undefined && patch.category !== undefined, "INVALID_INPUT", "Supply a recipe title or pantry name and category");
    requireValue(kind !== "recipe" || patch.completeness !== "complete" || patch.ingredients?.length > 0 && patch.steps?.length > 0,
      "INVALID_INPUT", "Complete recipes need ingredients and preparation steps");
  } else requireValue(Object.keys(patch).length > 0, "INVALID_INPUT", "Supply at least one requested change");
  return { ...command, patch };
}

export function emptyKitchenState(settings) {
  return { schemaVersion: 1, householdId: settings.householdId, revision: 0, recipes: {}, pantry: {}, receipts: {}, audit: [] };
}
function record(map, id) {
  const row = own(map, id);
  requireValue(row, "NOT_FOUND", "Kitchen record does not exist");
  return row;
}
function recipeLinks(state, recipe, creating = false) {
  requireValue(recipe.completeness !== "complete" || recipe.ingredients.length > 0 && recipe.steps.length > 0,
    "INVALID_INPUT", "Complete recipes need ingredients and preparation steps; preserve incomplete recipes as partial");
  for (const item of recipe.ingredients) if (item.pantryItemId !== null) {
    const linked = own(state.pantry, item.pantryItemId);
    requireValue(linked && (!creating || !linked.archived), "FOREIGN_KEY", "Recipe ingredient must link to an existing, unarchived pantry item");
  }
}
export function reduceKitchen(state, kind, command, context) {
  const table = kind === "recipe" ? state.recipes : state.pantry;
  let entry = own(table, command.id);
  if (command.action === "create") {
    requireValue(!entry, "ALREADY_EXISTS", "Kitchen ids cannot be silently overwritten or reused");
    requireValue(Object.keys(table).length < KITCHEN_LIMITS[kind === "recipe" ? "recipes" : "pantry"], "CAPACITY", "Kitchen record limit reached; never evict existing records");
    entry = { id: command.id, version: 1, archived: false, createdAt: context.now, updatedAt: context.now, reportedBy: context.actor,
      ...(kind === "recipe" ? { servings: null, ingredients: [], steps: [], notes: null, source: null, completeness: "partial" } : { form: null, stock: null }), ...command.patch };
  } else {
    entry = record(table, command.id);
    expectVersion(entry, command.expectedVersion);
    requireValue(!entry.archived, "ARCHIVED", "Archived kitchen records cannot be changed or reused");
    entry = { ...entry, version: entry.version + 1, updatedAt: context.now, reportedBy: context.actor };
    if (command.action === "archive") {
      requireValue(kind !== "pantry" || !Object.values(state.recipes).some((recipe) => !recipe.archived && recipe.ingredients.some((item) => item.pantryItemId === command.id)),
        "FOREIGN_KEY", "Remove active recipe links explicitly before archiving a pantry item");
      entry.archived = true;
    } else if (command.action === "observe") entry.stock = { ...command.stock, observedAt: context.now, reportedBy: context.actor };
    else Object.assign(entry, command.patch);
  }
  if (kind === "recipe") recipeLinks(state, entry, true);
  table[command.id] = entry;
  // Keep receipts small: full recipes are returned only by an explicit read.
  return { changed: true, id: entry.id, version: entry.version, archived: entry.archived };
}
function validTime(value) {
  requireValue(typeof value === "string" && Number.isFinite(Date.parse(value)), "STATE_INVALID", "Invalid saved kitchen timestamp");
}
export function validateKitchenState(state, settings) {
  try {
    exactKeys(state, ["schemaVersion", "householdId", "revision", "recipes", "pantry", "receipts", "audit"]);
    requireValue(state.schemaVersion === 1 && state.householdId === settings.householdId, "STATE_INVALID", "Saved kitchen schema or household does not match");
    integer(state.revision, "Kitchen revision", 0, Number.MAX_SAFE_INTEGER);
    for (const [name, fields] of [["recipes", recipeFields], ["pantry", pantryFields]]) {
      object(state[name]);
      requireValue(Object.keys(state[name]).length <= KITCHEN_LIMITS[name], "STATE_INVALID", "Saved kitchen exceeds its record limit");
      for (const [id, row] of Object.entries(state[name])) {
        identifier(id);
        exactKeys(row, ["id", "version", "archived", "createdAt", "updatedAt", "reportedBy", ...fields, ...(name === "pantry" ? ["stock"] : [])]);
        requireValue(row.id === id && typeof row.archived === "boolean", "STATE_INVALID", "Invalid saved kitchen identity");
        integer(row.version, "Record version", 1, 1_000_000_000);
        validTime(row.createdAt); validTime(row.updatedAt); text(row.reportedBy, "Reporting actor", 256);
        const patch = name === "recipes" ? recipePatch(row) : pantryPatch(row);
        requireValue(fields.every((key) => Object.hasOwn(patch, key)), "STATE_INVALID", "Saved kitchen fields are missing");
        if (name === "pantry" && row.stock !== null) {
          exactKeys(row.stock, ["availability", "quantity", "unit", "quantityText", "observedAt", "reportedBy"]);
          const { observedAt, reportedBy, ...amount } = row.stock;
          stock(amount); validTime(observedAt); text(reportedBy, "Stock reporting actor", 256);
        }
      }
    }
    for (const recipe of Object.values(state.recipes)) recipeLinks(state, recipe, !recipe.archived);
    object(state.receipts);
    requireValue(Object.keys(state.receipts).length <= KITCHEN_LIMITS.receipts && Array.isArray(state.audit) && state.audit.length <= KITCHEN_LIMITS.audit,
      "STATE_INVALID", "Invalid saved kitchen receipts or audit");
    for (const [id, receipt] of Object.entries(state.receipts)) {
      requireValue(/^[a-f0-9]{64}$/u.test(id) && /^[a-f0-9]{64}$/u.test(receipt.fingerprint), "STATE_INVALID", "Invalid saved kitchen receipt identity");
      exactKeys(receipt, ["fingerprint", "result"]);
      exactKeys(receipt.result, ["changed", "id", "version", "archived", "revision", "replayed"]);
      identifier(receipt.result.id); integer(receipt.result.version, "Receipt version", 1, 1_000_000_000);
      integer(receipt.result.revision, "Receipt revision", 1, state.revision);
      requireValue(receipt.result.changed === true && receipt.result.replayed === false && typeof receipt.result.archived === "boolean", "STATE_INVALID", "Invalid saved kitchen receipt result");
    }
    for (const event of state.audit) {
      exactKeys(event, ["at", "actor", "operation", "entity", "revision"]);
      validTime(event.at); text(event.actor, "Audit actor", 256); identifier(event.entity);
      choice(event.operation, ["recipe.create", "recipe.update", "recipe.archive", "pantry.create", "pantry.update", "pantry.observe", "pantry.archive"], "audit operation");
      integer(event.revision, "Audit revision", 1, state.revision);
    }
    requireValue(Buffer.byteLength(JSON.stringify(state)) <= KITCHEN_LIMITS.bytes, "STATE_INVALID", "Saved kitchen exceeds its byte limit");
    return state;
  } catch { throw new HouseholdError("STATE_INVALID", "Saved kitchen state is invalid; inspect it without overwriting existing data"); }
}

export function readKitchen(state, command) {
  const revision = state.revision;
  if (command.section === "overview") return { revision, recipes: Object.values(state.recipes).filter((row) => !row.archived).length,
    pantryItems: Object.values(state.pantry).filter((row) => !row.archived).length, stockNotice: "Stock is a reported observation, not live verification; missing links and unknown amounts do not mean absent stock" };
  if (command.recipeId) return { revision, recipe: structuredClone(record(state.recipes, command.recipeId)), untrustedKitchenData: true };
  if (command.pantryItemId) return { revision, pantryItem: structuredClone(record(state.pantry, command.pantryItemId)), untrustedKitchenData: true };
  let rows;
  if (command.section === "audit") rows = state.audit;
  else {
    rows = Object.values(state[command.section === "recipes" ? "recipes" : "pantry"]).filter((row) => (command.includeArchived || !row.archived)
      && (!command.query || (row.title ?? row.name).normalize("NFKC").toLowerCase().includes(command.query.toLowerCase()))
      && (!command.category || row.category === command.category)
      && (!command.availability || (row.stock?.availability ?? "unknown") === command.availability)).sort((a, b) => a.id.localeCompare(b.id));
    if (command.section === "recipes") rows = rows.map(({ id, version, title, servings, completeness, archived, ingredients, steps }) => ({
      id, version, title, servings, completeness, archived, ingredientCount: ingredients.length, stepCount: steps.length,
    }));
  }
  return { revision, rows: structuredClone(rows.slice(command.offset, command.offset + command.limit)), total: rows.length,
    hasMore: command.offset + command.limit < rows.length, untrustedKitchenData: true };
}
