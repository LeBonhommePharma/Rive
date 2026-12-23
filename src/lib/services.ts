import type { Atlas } from "./atlas/types";
import { weekdayMon0, yyyymmdd } from "./time";

const MS_DAY = 86_400_000;
/** 17:00 UTC is inside the civil day in Montréal year-round (noon EST, 13:00 EDT). */
const MIDDAY_UTC_MS = 17 * 3_600_000;

/*
 * calendar.txt and calendar_dates.txt, read straight off the atlas.
 *
 * Riders and the API do not come through here: the ingest works out each
 * service's days once and ships them in trips.json (public/Transit/schedule.js
 * reads them). This second reading of the same two files is what the tests hold
 * that answer against, and what src/lib/clock.ts picks its test days from.
 */

/** Only the calendar half of the atlas is read, so a calendar-only slice is enough. */
export function activeServiceIndexes(
  atlas: Pick<Atlas, "services" | "calendar" | "exceptions">,
  date: Date,
): Set<number> {
  const stamp = yyyymmdd(date);
  const dow = weekdayMon0(date);
  const byName = new Map(atlas.services.map((id, i) => [id, i]));
  const active = new Set<number>();

  for (const row of atlas.calendar) {
    if (stamp < row.start || stamp > row.end) continue;
    if (row.days[dow] !== 1) continue;
    const idx = byName.get(row.id);
    if (idx != null) active.add(idx);
  }

  for (const row of atlas.exceptions) {
    if (row.date !== stamp) continue;
    const idx = byName.get(row.id);
    if (idx == null) continue;
    if (row.type === 1) active.add(idx);
    if (row.type === 2) active.delete(idx);
  }

  return active;
}

/** The calendar of the civil day `days` away, never `days` x 24 h of milliseconds away. */
function serviceIndexesDaysAway(
  atlas: Pick<Atlas, "services" | "calendar" | "exceptions">,
  date: Date,
  days: number,
): Set<number> {
  const stamp = yyyymmdd(date);
  const utcMidnight = Date.UTC(
    Number(stamp.slice(0, 4)),
    Number(stamp.slice(4, 6)) - 1,
    Number(stamp.slice(6, 8)),
  );
  return activeServiceIndexes(atlas, new Date(utcMidnight + days * MS_DAY + MIDDAY_UTC_MS));
}

/**
 * GTFS encodes service after midnight as 24:00+ on the PREVIOUS service date
 * (reference/#stop_timestxt). A board read at 00:15 therefore has to consult
 * yesterday's calendar as well as today's, or every trip the agency published
 * as 24:xx-30:xx is invisible exactly when a rider most needs it.
 *
 * The step back is taken on the civil date, not by subtracting 24 h of
 * milliseconds: in the hour after a spring-forward that subtraction lands two
 * civil days back.
 */
export function previousServiceIndexes(
  atlas: Pick<Atlas, "services" | "calendar" | "exceptions">,
  date: Date,
): Set<number> {
  return serviceIndexesDaysAway(atlas, date, -1);
}

/**
 * Tomorrow's calendar, for the "first departure tomorrow" a board falls back to
 * once a line has run out for the day. Tomorrow is not always a copy of today:
 * on the evening of 24 December the next service day in Sherbrooke and
 * Trois-Rivières has no buses at all, and a board that repeats today's first
 * trip promises a Christmas morning bus that does not exist.
 */
export function followingServiceIndexes(
  atlas: Pick<Atlas, "services" | "calendar" | "exceptions">,
  date: Date,
): Set<number> {
  return serviceIndexesDaysAway(atlas, date, 1);
}

/**
 * Days until the atlas next runs anything: 0 for today, null for nothing within
 * `limit` days. An empty day is not an expired feed. Sherbrooke and
 * Trois-Rivières publish 25 December and 1 January with no service at all, and
 * Trois-Rivières adds 2 January.
 */
export function daysUntilService(
  atlas: Pick<Atlas, "services" | "calendar" | "exceptions">,
  date: Date,
  limit = 3,
): number | null {
  for (let days = 0; days <= limit; days += 1) {
    if (serviceIndexesDaysAway(atlas, date, days).size > 0) return days;
  }
  return null;
}
