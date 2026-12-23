/** Read GTFS's CSV. Import-safe: reads only the paths it is given. */
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";

const MAX_SYNC_CSV_BYTES = 128 * 1024 * 1024;
export const MAX_CSV_BYTES = 512 * 1024 * 1024;
const MAX_CSV_ROW_CHARS = 2 * 1024 * 1024;
const MAX_STREAM_ROWS = 10_000_000;
const MAX_SYNC_ROWS = 1_000_000;
const MAX_FIELDS = 256;

export function parseCsvRow(row) {
  if (row.length > MAX_CSV_ROW_CHARS) throw new Error("GTFS row too large");
  if (!row.includes('"')) {
    const out = row.split(",");
    if (out.length > MAX_FIELDS) throw new Error("GTFS row has too many fields");
    return out;
  }
  const out = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < row.length; i++) {
    const c = row[i];
    if (quoted) {
      if (c !== '"') cur += c;
      else if (row[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  if (out.length > MAX_FIELDS) throw new Error("GTFS row has too many fields");
  return out;
}

/**
 * Joins lines back into rows: a quoted field may hold a line break, and then
 * the row is not over when the line is. Feed it lines, get rows.
 */
export function rowAssembler(label) {
  let open = "";
  return {
    push(line) {
      const text = open === "" ? line : `${open}\n${line}`;
      if (text.length > MAX_CSV_ROW_CHARS) throw new Error(`GTFS row too large: ${label}`);
      let quotes = 0;
      for (let at = text.indexOf('"'); at !== -1; at = text.indexOf('"', at + 1)) quotes += 1;
      if (quotes % 2 === 1) {
        open = text;
        return null;
      }
      open = "";
      return text === "" ? null : text;
    },
    end() {
      if (open !== "") throw new Error(`GTFS file ends inside a quoted field: ${label}`);
    },
  };
}

function record(headers, row) {
  const cols = parseCsvRow(row);
  const out = {};
  for (let j = 0; j < headers.length; j++) out[headers[j]] = (cols[j] ?? "").trim();
  return out;
}

const headersOf = (row) => parseCsvRow(row.replace(/^\uFEFF/, "")).map((h) => h.trim());

export function readCsvSync(path) {
  if (!existsSync(path)) return { headers: [], rows: [] };
  if (statSync(path).size > MAX_SYNC_CSV_BYTES) throw new Error(`GTFS file too large for bounded sync read: ${path}`);
  const assembler = rowAssembler(path);
  let headers = null;
  const rows = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const row = assembler.push(line);
    if (row === null) continue;
    if (!headers) headers = headersOf(row);
    else if (rows.push(record(headers, row)) > MAX_SYNC_ROWS) throw new Error(`GTFS row count too large for sync read: ${path}`);
  }
  assembler.end();
  return { headers: headers ?? [], rows };
}

export async function readCsvStream(path, onRow) {
  if (!existsSync(path)) return;
  if (statSync(path).size > MAX_CSV_BYTES) throw new Error(`GTFS file too large: ${path}`);
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  const assembler = rowAssembler(path);
  let headers = null;
  let rows = 0;
  for await (const line of lines) {
    const row = assembler.push(line);
    if (row === null) continue;
    if (!headers) {
      headers = headersOf(row);
      continue;
    }
    rows += 1;
    if (rows > MAX_STREAM_ROWS) throw new Error(`GTFS row count too large: ${path}`);
    onRow(record(headers, row));
  }
  assembler.end();
}
