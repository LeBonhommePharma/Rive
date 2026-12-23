/**
 * Fail-closed GTFS calendar coverage. Import-safe: no network, no writes.
 */

function yyyymmddStamp(value) {
  if (value == null) return "";
  const stamp = String(value).trim();
  return /^\d{8}$/.test(stamp) ? stamp : "";
}

export function montrealYyyymmdd(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Montreal",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const y = parts.find((p) => p.type === "year")?.value;
  const m = parts.find((p) => p.type === "month")?.value;
  const d = parts.find((p) => p.type === "day")?.value;
  return `${y}${m}${d}`;
}

/**
 * The last day a feed can show riders departures: the earlier of its declared
 * feed_end_date and the last date its own calendar schedules. A declared end
 * can outrun the schedule (RTC declared 20270518 with nothing after 20270319),
 * and an end that does would advertise months of blank boards as covered.
 */
export function feedCoverageEnd(declared, derived) {
  const a = yyyymmddStamp(declared);
  const b = yyyymmddStamp(derived);
  if (a && b) return a < b ? a : b;
  return a || b;
}

/**
 * Latest YYYYMMDD from calendar.end, exception dates, and meta.end.
 * @param {{calendar?: Array<{end?: string}>, exceptions?: Array<{date?: string}>, meta?: {end?: string}}} [pack]
 */
export function coverageEndYyyymmdd({ calendar = [], exceptions = [], meta } = {}) {
  let end = "";
  for (const row of calendar) {
    const stamp = yyyymmddStamp(row?.end);
    if (stamp > end) end = stamp;
  }
  for (const row of exceptions) {
    const stamp = yyyymmddStamp(row?.date);
    if (stamp > end) end = stamp;
  }
  const metaEnd = yyyymmddStamp(meta?.end);
  if (metaEnd > end) end = metaEnd;
  return end;
}

function packFromUnknown(value) {
  if (!value || typeof value !== "object") return { calendar: [], exceptions: [], meta: undefined };
  if (Array.isArray(value.calendar) || Array.isArray(value.exceptions) || value.meta) {
    return {
      calendar: Array.isArray(value.calendar) ? value.calendar : [],
      exceptions: Array.isArray(value.exceptions) ? value.exceptions : [],
      meta: value.meta,
    };
  }
  return { calendar: [], exceptions: [], meta: undefined };
}

/**
 * Refuse a feed whose coverage ends before today (America/Montreal).
 * First arg is a YYYYMMDD string or a packed { calendar, exceptions, meta }.
 */
export function assertCoverageIncludesToday(coverageEnd, todayYyyymmdd) {
  const today = yyyymmddStamp(todayYyyymmdd) || montrealYyyymmdd();
  if (!today) throw new Error(`invalid today stamp: ${todayYyyymmdd}`);
  const end =
    typeof coverageEnd === "string" || typeof coverageEnd === "number"
      ? yyyymmddStamp(coverageEnd)
      : coverageEndYyyymmdd(packFromUnknown(coverageEnd));
  if (!end || end < today) {
    const city =
      coverageEnd && typeof coverageEnd === "object" ? coverageEnd.meta?.city || coverageEnd.city || "unknown" : "unknown";
    throw new Error(
      `GTFS coverage for ${city} ends on ${end || "none"}, which is before today ${today} (America/Montreal)`,
    );
  }
}

const DAY_MS = 86_400_000;

function utcDay(stamp) {
  return Date.UTC(Number(stamp.slice(0, 4)), Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8)));
}

/**
 * Feeds that run out within `withinDays` with nothing registered to follow them.
 *
 * `assertCoverageIncludesToday` judges a whole city by its latest date, so a
 * second agency that has run out hides behind the first: on 2026-12-23 RTL's
 * file ended 20270103 inside a Montréal atlas that ran to 20270321, and nothing
 * would have said a word when Longueuil went blank. This looks at each feed.
 *
 * @param {Array<{city?: string, feed?: string, coverageEnd?: string, successorFrom?: string}>} feeds
 */
export function endingFeeds(feeds, todayYyyymmdd, withinDays = 14) {
  const today = yyyymmddStamp(todayYyyymmdd) || montrealYyyymmdd();
  const out = [];
  for (const row of Array.isArray(feeds) ? feeds : []) {
    const end = yyyymmddStamp(row?.coverageEnd);
    if (!end || yyyymmddStamp(row.successorFrom)) continue;
    const daysLeft = Math.round((utcDay(end) - utcDay(today)) / DAY_MS);
    if (daysLeft <= withinDays) out.push({ city: row.city, feed: row.feed, coverageEnd: end, daysLeft });
  }
  return out;
}
