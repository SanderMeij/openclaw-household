import { requireValue, dateOnly, timeOnly, timezone } from "./validation.js";

function wallParts(formatter, instant) {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
  return { year: +parts.year, month: +parts.month, day: +parts.day, hour: +parts.hour, minute: +parts.minute, second: +parts.second };
}

// A wall-clock time is accepted only when it has exactly one corresponding
// instant. Never silently shift a DST gap or choose one side of a DST fold.
export function scheduleInstant(schedule) {
  const date = dateOnly(schedule.date);
  const time = timeOnly(schedule.localTime);
  const zone = timezone(schedule.timezone);
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const offsets = new Set();
  for (let hours = -48; hours <= 48; hours += 6) {
    const instant = naive + hours * 3600000;
    const p = wallParts(formatter, new Date(instant));
    offsets.add(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - instant);
  }
  const matches = [...offsets].map((offset) => naive - offset).filter((instant) => {
    const p = wallParts(formatter, new Date(instant));
    return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute && p.second === 0;
  });
  requireValue(matches.length === 1, matches.length ? "AMBIGUOUS_LOCAL_TIME" : "NONEXISTENT_LOCAL_TIME",
    "This local time is ambiguous or absent during a timezone transition; ask for a different explicit time");
  return new Date(matches[0]).toISOString();
}
