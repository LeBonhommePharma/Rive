// Temporary: what RTC's two live publications say for each holiday date.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
const url = "https://cdn.rtcquebec.ca/Site_Internet/DonneesOuvertes/googletransit.zip";
const seen = new Map();
const rows = (p) => { if (!existsSync(p)) return []; const [h, ...l] = readFileSync(p, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean); const k = h.split(",").map((x) => x.trim()); return l.map((x) => { const c = x.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((y) => y.replace(/,$/, "").replace(/^"|"$/g, "")); return Object.fromEntries(k.map((n, i) => [n, (c[i] ?? "").trim()])); }); };
for (let i = 0; i < 6 && !seen.has('20261223'); i++) { const d = `/tmp/rtc${i}`; mkdirSync(d); execFileSync("curl", ["-sSL", "--fail", "-H", "Cache-Control: no-cache", "-o", `${d}/f.zip`, `${url}?_=${Date.now()}${i}`]); execFileSync("unzip", ["-q", `${d}/f.zip`, "-d", d]); const s = rows(`${d}/feed_info.txt`)[0].feed_start_date; if (!seen.has(s)) seen.set(s, d); await new Promise((r) => setTimeout(r, 1500)); }
console.log("RTCDIFF publications", [...seen.keys()].join(" "));
const d = seen.get("20261223") || [...seen.values()][0];
const min = (t) => { const [h, m, x] = t.split(":").map(Number); return h * 60 + m + ((x || 0) >= 30 ? 1 : 0); };
const trips = new Map(rows(`${d}/trips.txt`).map((t) => [t.trip_id, t])); const by = new Map(); for (const s of rows(`${d}/stop_times.txt`)) { const t = trips.get(s.trip_id); let x = by.get(t.service_id); if (!x) by.set(t.service_id, (x = new Set())); x.add(`${t.route_id}|${s.stop_id}|${min(s.departure_time || s.arrival_time)}`); }
const dates = new Map(); for (const e of rows(`${d}/calendar_dates.txt`)) if (e.exception_type === "1") dates.set(e.date, [...(dates.get(e.date) || []), e.service_id]);
const atlas = JSON.parse(readFileSync("public/data/quebec/atlas.json", "utf8")), tt = JSON.parse(readFileSync("public/data/quebec/timetable.json", "utf8")); const ix = new Map(atlas.services.map((x, i) => [x, i])); const short = new Map(atlas.routes.map((r) => [r.id, r.shortName]));
console.log("RTCDIFF committed", atlas.meta.updated);
for (const day of ["20261223", "20261224", "20261225", "20261226", "20261227", "20261228", "20261229", "20261230", "20261231", "20270101", "20270102", "20270103", "20270104"]) {
  const on = new Set(atlas.exceptions.filter((e) => e.date === day && e.type === 1).map((e) => ix.get(e.id))); const a = new Set(); for (const [stop, es] of Object.entries(tt)) if (!stop.startsWith("stlevis:")) for (const e of es) if (e.s.some((x) => on.has(x))) for (const t of e.t) a.add(`${e.r}|${stop}|${t}`);
  const b = new Set(); for (const id of dates.get(day) || []) for (const k of by.get(id) || []) b.add(k);
  const gone = [...a].filter((k) => !b.has(k)), added = [...b].filter((k) => !a.has(k)); const lines = (l) => [...new Set(l.map((k) => short.get(k.split("|")[0]) || k.split("|")[0]))].slice(0, 15).join(",");
  console.log(`RTCDIFF ${day} | committed ${a.size} live ${b.size} | only committed ${gone.length} [${lines(gone)}] | only live ${added.length} [${lines(added)}]`);
}
