// Temporary: prints what each candidate publication says for the holiday dates.
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
const FEEDS = {
  "sttr-aut26": "https://sttr.qc.ca/app/uploads/2026/08/sttr_aut26.zip",
  "sttr-hiv27": "https://www.donneesquebec.ca/recherche/dataset/a2d3c9de-4045-41e3-b2ea-5bb64bd8c50f/resource/71d94f75-5a36-4789-b581-a21d49dcd5f5/download/hiv27_v1.zip",
  "rtl-20261105": "https://gtfs.rtl-longueuil.qc.ca/archive/2026/RTL_202610291532.zip",
  "rtl-20270104": "https://gtfs.rtl-longueuil.qc.ca/archive/2027/RTL_202611021138.zip",
};
const DATES = [];
for (let d = Date.UTC(2026, 11, 20); d <= Date.UTC(2027, 0, 11); d += 86400000) DATES.push(new Date(d).toISOString().slice(0, 10).replaceAll("-", ""));
const split = (l) => { const o = []; let c = "", q = false; for (let i = 0; i < l.length; i++) { const ch = l[i]; if (q) { if (ch === '"') { if (l[i + 1] === '"') { c += '"'; i++; } else q = false; } else c += ch; } else if (ch === '"') q = true; else if (ch === ",") { o.push(c); c = ""; } else c += ch; } o.push(c); return o; };
async function csv(p, on) { if (!existsSync(p)) return 0; let h, n = 0; for await (const raw of createInterface({ input: createReadStream(p), crlfDelay: Infinity })) { if (!raw) continue; const c = split(h ? raw : raw.replace(/^\uFEFF/, "")); if (!h) { h = c.map((x) => x.trim()); continue; } const r = {}; h.forEach((k, i) => (r[k] = (c[i] ?? "").trim())); n++; on(r); } return n; }
const sets = {};
for (const [name, url] of Object.entries(FEEDS)) {
  console.log(`\n=== ${name} ${url}`);
  const dir = `/tmp/probe/${name}`; mkdirSync(dir, { recursive: true });
  try { execFileSync("curl", ["-sSL", "--fail", "--retry", "3", "--proto", "=https", "--proto-redir", "=https", "-D", `${dir}/h.txt`, "-o", `${dir}/f.zip`, url], { stdio: "inherit" }); } catch (e) { console.log("FETCH FAILED", e.status); continue; }
  console.log(readFileSync(`${dir}/h.txt`, "utf8").split(/\r?\n/).filter((l) => /^(HTTP|last-modified|content-length|location|content-type)/i.test(l)).join(" | "));
  console.log("sha256", createHash("sha256").update(readFileSync(`${dir}/f.zip`)).digest("hex").slice(0, 16));
  execFileSync("unzip", ["-o", "-q", `${dir}/f.zip`, "-d", dir]);
  console.log(execFileSync("unzip", ["-l", `${dir}/f.zip`], { encoding: "utf8" }));
  await csv(`${dir}/feed_info.txt`, (r) => console.log("feed_info", JSON.stringify(r)));
  const cal = [], ex = [], tripSvc = new Map(), tripRoute = new Map(), routes = new Map(), stops = new Set(), names = new Map();
  await csv(`${dir}/calendar.txt`, (r) => cal.push(r)); await csv(`${dir}/calendar_dates.txt`, (r) => ex.push(r));
  await csv(`${dir}/routes.txt`, (r) => routes.set(r.route_id, r.route_short_name)); await csv(`${dir}/stops.txt`, (r) => { stops.add(r.stop_id); names.set(r.stop_id, r.stop_name); });
  await csv(`${dir}/trips.txt`, (r) => { tripSvc.set(r.trip_id, r.service_id); tripRoute.set(r.trip_id, r.route_id); });
  sets[name] = { routes: new Set(routes.keys()), shorts: new Set(routes.values()), stops };
  const dep = new Map(), last = new Map(), first = new Map(), rts = new Map();
  await csv(`${dir}/stop_times.txt`, (r) => { const s = tripSvc.get(r.trip_id); const [h, m] = (r.departure_time || r.arrival_time).split(":").map(Number); const t = h * 60 + m; dep.set(s, (dep.get(s) || 0) + 1); if (!(last.get(s) >= t)) last.set(s, t); if (!(first.get(s) <= t)) first.set(s, t); if (!rts.has(s)) rts.set(s, new Set()); rts.get(s).add(routes.get(tripRoute.get(r.trip_id))); });
  const cs = cal.map((r) => r.start_date).sort(), ce = cal.map((r) => r.end_date).sort(), xd = ex.map((r) => r.date).sort();
  console.log(`routes ${routes.size} stops ${stops.size} trips ${tripSvc.size} calendar ${cal.length} [${cs[0]}..${ce.at(-1)}] exceptions ${ex.length} t1 ${ex.filter((e) => e.exception_type === "1").length} t2 ${ex.filter((e) => e.exception_type === "2").length} [${xd[0]}..${xd.at(-1)}]`);
  if (cal.length && cal.length < 20) cal.forEach((r) => console.log("cal", JSON.stringify(r)));
  if (ex.length && ex.length < 40) ex.forEach((r) => console.log("ex", JSON.stringify(r)));
  const clk = (t) => `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
  const dn = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  for (const d of DATES) { const u = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6))); const w = (u.getUTCDay() + 6) % 7; const s = new Set(); for (const r of cal) if (d >= r.start_date && d <= r.end_date && r[dn[w]] === "1") s.add(r.service_id); for (const e of ex) if (e.date === d) { if (e.exception_type === "1") s.add(e.service_id); if (e.exception_type === "2") s.delete(e.service_id); } let n = 0, l = 0, f = 9999; const rs = new Set(); for (const x of s) { n += dep.get(x) || 0; l = Math.max(l, last.get(x) || 0); f = Math.min(f, first.get(x) ?? 9999); for (const q of rts.get(x) || []) rs.add(q); } console.log(`  ${u.toUTCString().slice(0, 3)} ${d} services ${s.size} stop_times ${n} routes ${rs.size} first ${n ? clk(f) : "-"} last ${n ? clk(l) : "-"} ${[...s].slice(0, 5).join(",")}`); }
}
for (const [a, b] of [["sttr-aut26", "sttr-hiv27"], ["rtl-20261105", "rtl-20270104"]]) { if (!sets[a] || !sets[b]) continue; const x = (k) => { const A = sets[a][k], B = sets[b][k]; return `${k}: ${a} ${A.size}, ${b} ${B.size}, shared ${[...A].filter((i) => B.has(i)).length}`; }; console.log(`\n${x("routes")} | ${x("shorts")} | ${x("stops")}`); }
