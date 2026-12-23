const toMinutes = (h, m) => Number(h) * 60 + Number(m);

/** "22:00-07:00" -> { start, end } in minutes, or null when empty (no quiet hours). */
export function parseQuietHours(text) {
  if (!text) return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(text.trim());
  if (!match) throw new Error(`QUIET_HOURS must look like 22:00-07:00, not "${text}"`);
  return { start: toMinutes(match[1], match[2]), end: toMinutes(match[3], match[4]) };
}

/** Returns { endsAt } while quiet hours are on, otherwise null. */
export function inQuietHours(quiet, timeZone, now) {
  if (!quiet) return null;
  const minute = minuteOfDay(timeZone, now);
  const { start, end } = quiet;
  const active = start < end ? minute >= start && minute < end : minute >= start || minute < end;
  if (!active) return null;
  return { endsAt: startOfMinute(now) + ((end - minute + 1440) % 1440) * 60_000 };
}

/** The calendar day in the owner's time zone. */
export function localDay(timeZone, now) {
  const startsAt = startOfMinute(now) - minuteOfDay(timeZone, now) * 60_000;
  return { startsAt, endsAt: startsAt + 1440 * 60_000 };
}

const startOfMinute = (now) => Math.floor(now / 60_000) * 60_000;

function minuteOfDay(timeZone, now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  return toMinutes(parts.hour, parts.minute);
}
