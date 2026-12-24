// Temporary: open the composed page in a real Chrome and report what a rider would see.
import { spawn } from "node:child_process";
import { createReadStream, existsSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
createServer((req, res) => {
  let path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^\/transit\/?/, "/");
  if (path === "/") path = "/index.html";
  const file = join("_stage", path);
  if (!existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
}).listen(8080);

const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--remote-debugging-port=9222", "--window-size=1100,1000", "--lang=fr-CA", "--accept-lang=fr-CA", "--enable-unsafe-swiftshader", "--user-data-dir=/tmp/chrome", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let target;
for (let i = 0; i < 40 && !target; i++) {
  await sleep(500);
  target = await fetch("http://127.0.0.1:9222/json").then((r) => r.json()).then((list) => list.find((t) => t.type === "page")).catch(() => undefined);
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((done) => ws.addEventListener("open", done));
let id = 0;
const waiting = new Map();
const problems = [];
ws.addEventListener("message", ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.id) return waiting.get(msg.id)?.(msg.result ?? msg.error);
  if (msg.method === "Runtime.exceptionThrown") problems.push(`EXCEPTION ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`);
  if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") problems.push(`LOG ${msg.params.entry.text} ${msg.params.entry.url ?? ""}`);
  if (msg.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(msg.params.type)) problems.push(`CONSOLE ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
  if (msg.method === "Page.javascriptDialogOpening") problems.push(`DIALOG ${msg.params.message}`);
});
const send = (method, params = {}) => new Promise((done) => { waiting.set(++id, done); ws.send(JSON.stringify({ id, method, params })); });
const run = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) problems.push(`EVAL ${expression.slice(0, 80)}: ${r.exceptionDetails.exception?.description}`);
  return r.result?.value;
};
mkdirSync("_shots", { recursive: true });
const shot = async (name) => writeFileSync(`_shots/${name}.jpg`, Buffer.from((await send("Page.captureScreenshot", { format: "jpeg", quality: 45 })).data, "base64"));
const text = (box) => run(`(() => { const b = document.getElementById(${JSON.stringify(box)}); return b && !b.hidden ? b.innerText.replace(/\\s+/g, " ").slice(0, 700) : "(hidden)"; })()`);
const say = async (label, ...boxes) => { console.log(`\n== ${label}`); for (const b of boxes) console.log(`${b}: ${await text(b)}`); };
const type = (box, value, event) => run(`(() => { const b = document.getElementById("${box}"); b.focus(); b.value = ${JSON.stringify(value)}; b.dispatchEvent(new Event("${event}", { bubbles: true })); b.blur(); })()`);
const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)})?.click() ?? "none"`);

await Promise.all([send("Page.enable"), send("Runtime.enable"), send("Log.enable")]);
await send("Emulation.setTimezoneOverride", { timezoneId: "America/Toronto" });
const { userAgent } = await send("Browser.getVersion");
await send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: "fr-CA" });
const t0 = Date.now();
await send("Page.navigate", { url: "http://localhost:8080/transit/" });
for (let i = 0; i < 60 && (await run(`document.querySelectorAll("#lines button").length`)) === 0; i++) await sleep(250);
console.log(`lines shown after ${Date.now() - t0} ms`);
await sleep(4000);
await shot("quebec");
await say("Québec, first view", "tool-status", "load-err", "nearby", "lines", "bikes", "gpu", "wx");
await type("q", "Youville", "input");
await sleep(600);
await click("#hits button");
await sleep(1500);
await say("Québec, a stop", "board", "due", "tool-status");
await type("dest", "Université Laval", "input");
await sleep(800);
await say("Québec, destination hits", "dest-hits");
await click("#dest-hits button");
await sleep(2500);
await say("Québec, a trip", "trips");
await shot("quebec-trip");
await type("at", "06:15", "change");
await sleep(1500);
await say("Québec, 06:15", "board", "trips");
await type("at", "", "change");
await click("#theme");
await click("#pitch");
await sleep(1500);
await shot("quebec-night");
for (const city of ["montreal", "sherbrooke", "trois-rivieres"]) {
  const from = Date.now();
  await click(`[data-city="${city}"]:not([data-visit])`);
  for (let i = 0; i < 40 && !(await run(`document.querySelector('[data-city="${city}"]:not([data-visit])').classList.contains("on") && document.querySelectorAll("#lines button").length > 0`)); i++) await sleep(250);
  console.log(`\n${city} after ${Date.now() - from} ms`);
  await sleep(2500);
  await say(city, "tool-status", "load-err", "nearby", "lines");
  await click("#lines button");
  await click("#nearby button");
  await sleep(1200);
  await say(`${city}, a stop and a line`, "board", "due", "map-hud");
  await shot(city);
}
await send("Page.navigate", { url: "http://localhost:8080/transit/?city=montreal&stop=STATION_M118" });
await sleep(6000);
await say("A link to a stop in Montréal", "board", "tool-status", "load-err");
const before = problems.length;
await send("Page.navigate", { url: "http://localhost:8080/transit/watch.html" });
await sleep(2000);
console.log("\n== watch", await run("document.body.innerText.replace(/\\s+/g, ' ').slice(0, 300)"), problems.length - before);
console.log(`\n== problems (${problems.length})\n${[...new Set(problems)].map((p) => `${problems.filter((q) => q === p).length} x ${p}`).join("\n")}`);
chrome.kill();
process.exit(0);
// Wed Dec 23 23:53:50 UTC 2026
// Wed Dec 23 23:57:14 UTC 2026
