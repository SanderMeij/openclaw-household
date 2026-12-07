export class HouseholdError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "HouseholdError";
    this.code = code;
    this.details = details;
  }
}

export function requireValue(condition, code, message, details) {
  if (!condition) throw new HouseholdError(code, message, details);
}

export function object(value, label = "Input") {
  requireValue(value !== null && typeof value === "object" && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value)), "INVALID_INPUT", `${label} must be a plain object`);
  return value;
}

export function exactKeys(value, allowed) {
  object(value);
  requireValue(Object.keys(value).every((key) => allowed.includes(key)), "INVALID_INPUT", "Unknown input field");
}

export function text(value, label, limit = 120) {
  requireValue(typeof value === "string", "INVALID_INPUT", `${label} must be text`);
  const result = value.normalize("NFKC").trim().replace(/\s+/gu, " ");
  requireValue(result.length > 0 && result.length <= limit && !/[\u0000-\u001f\u007f]/u.test(result),
    "INVALID_INPUT", `${label} has an invalid length or control characters`);
  return result;
}

export function identifier(value, label = "Identifier") {
  requireValue(typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/u.test(value)
    && !["constructor", "prototype", "__proto__"].includes(value), "INVALID_INPUT", `${label} is invalid`);
  return value;
}

export function integer(value, label, min, max) {
  requireValue(Number.isSafeInteger(value) && value >= min && value <= max,
    "INVALID_INPUT", `${label} must be an integer between ${min} and ${max}`);
  return value;
}

export function dateOnly(value) {
  requireValue(typeof value === "string" && /^(?:20|21)[0-9]{2}-[0-9]{2}-[0-9]{2}$/u.test(value),
    "INVALID_INPUT", "Use an explicit calendar date YYYY-MM-DD (years 2000–2199)");
  const parsed = new Date(`${value}T12:00:00.000Z`);
  requireValue(Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value,
    "INVALID_INPUT", "Invalid calendar date");
  return value;
}

export function addDays(date, days) {
  const parsed = new Date(`${dateOnly(date)}T12:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + integer(days, "Calendar-day offset", 0, 3650));
  return dateOnly(parsed.toISOString().slice(0, 10));
}

export function timeOnly(value) {
  requireValue(typeof value === "string" && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u.test(value),
    "INVALID_INPUT", "Use a local time HH:mm");
  return value;
}

export function timezone(value) {
  const result = text(value, "Timezone", 80);
  try { new Intl.DateTimeFormat("en", { timeZone: result }).format(0); }
  catch { throw new HouseholdError("INVALID_INPUT", "Unknown IANA timezone"); }
  return result;
}

export function localDate(instant, zone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(instant).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function unit(value) {
  requireValue(["count", "g", "ml", "unspecified"].includes(value), "INVALID_INPUT", "Use count, g, ml, or unspecified when the quantity cannot safely be normalized");
  return value;
}

export function own(map, key) {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

export function expectVersion(entity, expected) {
  requireValue(Number.isSafeInteger(expected) && expected === entity.version, "VERSION_CONFLICT",
    "Read the current record before changing it; another update may have arrived", { currentVersion: entity.version });
}
