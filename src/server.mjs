#!/usr/bin/env node
// exa-local-mcp: a local stdio MCP server (JSON-RPC 2.0, newline delimited) for the Exa REST API.
// Zero dependencies. Node.js 18 or newer. No telemetry. Nothing is written to disk.
import readline from "node:readline";
import { pathToFileURL } from "node:url";

export const SERVER_INFO = { name: "exa-local-mcp", version: "1.1.0" };
export const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const EXA_BASE = "https://api.exa.ai";

const MAX_QUERY = 2000;
const MAX_URL = 2048;
const MAX_IDS = 20;
const MAX_RESULTS = 25;
const MAX_TEXT_CHARS = 20000;
const MAX_OUTPUT_CHARS = 60000;

function envInt(name, fallback, min, max) {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

class InputError extends Error {}

function str(args, key, { required = false, max = MAX_QUERY } = {}) {
  const v = args[key];
  if (v === undefined || v === null) {
    if (required) throw new InputError("'" + key + "' is required");
    return undefined;
  }
  if (typeof v !== "string") throw new InputError("'" + key + "' must be a string");
  const t = v.trim();
  if (!t) {
    if (required) throw new InputError("'" + key + "' must not be empty");
    return undefined;
  }
  if (t.length > max) throw new InputError("'" + key + "' is longer than " + max + " characters");
  return t;
}

function intArg(args, key, def, min, max) {
  const v = args[key];
  if (v === undefined || v === null) return def;
  if (!Number.isInteger(v)) throw new InputError("'" + key + "' must be an integer");
  if (v < min || v > max) throw new InputError("'" + key + "' must be between " + min + " and " + max);
  return v;
}

function boolArg(args, key, def) {
  const v = args[key];
  if (v === undefined || v === null) return def;
  if (typeof v !== "boolean") throw new InputError("'" + key + "' must be true or false");
  return v;
}

function enumArg(args, key, allowed) {
  const v = str(args, key, { max: 40 });
  if (v === undefined) return undefined;
  if (!allowed.includes(v)) throw new InputError("'" + key + "' must be one of: " + allowed.join(", "));
  return v;
}

function dateArg(args, key) {
  const v = str(args, key, { max: 40 });
  if (v === undefined) return undefined;
  if (Number.isNaN(Date.parse(v))) throw new InputError("'" + key + "' must be an ISO 8601 date");
  return v;
}

// Exa Snapshot: ISO 8601 date (YYYY-MM-DD, midnight UTC) or ISO 8601 date-time with a zone.
// See https://exa.ai/docs/search/snapshot and https://exa.ai/docs/exa-spec.yaml
const SNAPSHOT_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SNAPSHOT_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

function validYmd(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function snapshotAsOfArg(args, key = "snapshot_as_of") {
  const v = str(args, key, { required: true, max: 40 });
  const bad = () => new InputError("'" + key + "' must be an ISO 8601 date (YYYY-MM-DD) or date-time with a zone (for example 2026-06-01T00:00:00Z)");
  let m = v.match(SNAPSHOT_DATE);
  if (m) {
    if (!validYmd(Number(m[1]), Number(m[2]), Number(m[3]))) throw bad();
    return v;
  }
  m = v.match(SNAPSHOT_DATETIME);
  if (!m) throw bad();
  if (!validYmd(Number(m[1]), Number(m[2]), Number(m[3]))) throw bad();
  if (Number(m[4]) > 23 || Number(m[5]) > 59 || (m[6] !== undefined && Number(m[6]) > 60)) throw bad();
  if (Number.isNaN(Date.parse(v))) throw bad();
  return v;
}

function domainList(args, key) {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length === 0 || v.length > 20) throw new InputError("'" + key + "' must be an array of 1 to 20 domains");
  return v.map((d) => {
    if (typeof d !== "string" || !/^[a-z0-9.-]{1,253}$/i.test(d.trim())) throw new InputError("'" + key + "' contains an invalid domain");
    return d.trim().toLowerCase();
  });
}

export function checkPublicHttpUrl(raw, key = "url") {
  if (typeof raw !== "string" || !raw.trim()) throw new InputError("'" + key + "' must be a non empty URL string");
  if (raw.length > MAX_URL) throw new InputError("'" + key + "' is longer than " + MAX_URL + " characters");
  let u;
  try { u = new URL(raw.trim()); } catch { throw new InputError("'" + key + "' is not a valid URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new InputError("'" + key + "' must use http or https");
  if (u.username || u.password) throw new InputError("'" + key + "' must not contain credentials");
  let host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new InputError("'" + key + "' must be a public URL");
  }
  if (isPrivateIp(host)) throw new InputError("'" + key + "' must be a public URL");
  if (!host.includes(".") && !host.includes(":")) throw new InputError("'" + key + "' must be a public URL");
  return u.toString();
}

export function isPrivateIp(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (m.slice(1).some((x) => Number(x) > 255)) return true;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (host.includes(":")) {
    const g = parseIpv6Groups(host.toLowerCase());
    if (!g) return true;
    const first5Zero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    const embedded = (hi, lo) => isPrivateIp([hi >> 8, hi & 255, lo >> 8, lo & 255].join("."));
    if (g.every((x) => x === 0)) return true; // ::
    if (first5Zero && g[5] === 0 && g[6] === 0 && g[7] === 1) return true; // ::1
    if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return true; // link local fe80::/10
    if ((g[0] & 0xffc0) === 0xfec0) return true; // deprecated site local
    if (first5Zero && g[5] === 0xffff) return embedded(g[6], g[7]); // IPv4 mapped, normalized to hex by the URL parser
    if (first5Zero && g[5] === 0 && (g[6] !== 0 || g[7] > 1)) return embedded(g[6], g[7]); // deprecated IPv4 compatible
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return embedded(g[6], g[7]); // IPv4 translated
    if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return embedded(g[6], g[7]); // NAT64 64:ff9b::/96
    if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true; // local use NAT64
    if (g[0] === 0x2002) return embedded(g[1], g[2]); // 6to4
    return false;
  }
  return false;
}

// Expands an IPv6 literal (no brackets) into 8 hextets, or null when it is not valid.
function parseIpv6Groups(input) {
  let h = input;
  const zone = h.indexOf("%");
  if (zone !== -1) h = h.slice(0, zone);
  let tail = null;
  const lastColon = h.lastIndexOf(":");
  const rest = h.slice(lastColon + 1);
  if (rest.includes(".")) {
    const m = rest.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m || m.slice(1).some((x) => Number(x) > 255)) return null;
    const o = m.slice(1).map(Number);
    tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    h = h.slice(0, lastColon + 1) + "0:0";
  }
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const toGroups = (part) => (part === "" ? [] : part.split(":").map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN)));
  const head = toGroups(halves[0]);
  const back = halves.length === 2 ? toGroups(halves[1]) : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - back.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array(fill).fill(0), ...back];
  } else {
    groups = head;
  }
  if (groups.length !== 8 || groups.some((x) => !Number.isInteger(x))) return null;
  if (tail) { groups[6] = tail[0]; groups[7] = tail[1]; }
  return groups;
}

function idOrUrlList(args) {
  const ids = args.ids;
  const urls = args.urls;
  if ((ids === undefined) === (urls === undefined)) throw new InputError("provide exactly one of 'ids' or 'urls'");
  const list = ids ?? urls;
  const key = ids !== undefined ? "ids" : "urls";
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_IDS) throw new InputError("'" + key + "' must be an array of 1 to " + MAX_IDS + " items");
  if (key === "urls") return { urls: list.map((x, i) => checkPublicHttpUrl(x, "urls[" + i + "]")) };
  return { ids: list.map((x, i) => {
    if (typeof x !== "string" || !x.trim() || x.length > MAX_URL) throw new InputError("'ids[" + i + "]' must be a non empty string");
    return x.trim();
  }) };
}

const numResultsProp = { type: "integer", minimum: 1, maximum: MAX_RESULTS, description: "Number of results (default from EXA_DEFAULT_NUM_RESULTS, or 5)" };
const textProp = { type: "boolean", description: "Include extracted page text (default true)" };
const maxCharsProp = { type: "integer", minimum: 100, maximum: MAX_TEXT_CHARS, description: "Maximum characters of page text per result (default 4000)" };

export const TOOLS = [
  {
    name: "exa_search",
    description: "Search the web with Exa and return ranked results, optionally with extracted page text.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        num_results: numResultsProp,
        type: { type: "string", enum: ["auto", "neural", "fast", "instant", "deep"], description: "Exa search type (default auto)" },
        category: { type: "string", enum: ["company", "research paper", "news", "pdf", "github", "personal site", "financial report", "people"] },
        include_domains: { type: "array", items: { type: "string" } },
        exclude_domains: { type: "array", items: { type: "string" } },
        start_published_date: { type: "string", description: "ISO 8601 date" },
        end_published_date: { type: "string", description: "ISO 8601 date" },
        include_text: textProp,
        max_characters: maxCharsProp,
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "exa_get_contents",
    description: "Get extracted page text for Exa result ids or public URLs.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "Exa result ids" },
        urls: { type: "array", items: { type: "string" }, description: "Public http or https URLs" },
        max_characters: maxCharsProp,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "exa_find_similar",
    description: "Find pages similar to a public URL with Exa.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http or https URL" },
        num_results: numResultsProp,
        exclude_source_domain: { type: "boolean" },
        include_text: textProp,
        max_characters: maxCharsProp,
      },
      required: ["url"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "exa_answer",
    description: "Get an answer with citations from Exa for a question.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Question to answer" },
        include_text: { type: "boolean", description: "Include source text in citations (default false)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "exa_snapshot_search",
    description: "Query Exa Snapshot: search the web, or get page contents for ids or public URLs, as pages were stored by a past date (snapshotAsOf). Provide a query, or ids or urls, but not both.",
    inputSchema: {
      type: "object",
      properties: {
        snapshot_as_of: { type: "string", description: "Required. ISO 8601 date (YYYY-MM-DD, read as midnight UTC) or date-time with a zone. Exa returns the newest stored version of each page by that instant." },
        query: { type: "string", description: "Search query. Uses POST /search with contents.snapshotAsOf. Omit when passing ids or urls." },
        ids: { type: "array", items: { type: "string" }, description: "Exa result ids. Uses POST /contents with snapshotAsOf." },
        urls: { type: "array", items: { type: "string" }, description: "Public http or https URLs. Uses POST /contents with snapshotAsOf." },
        num_results: numResultsProp,
        type: { type: "string", enum: ["auto", "lite"], description: "Search type for query mode. Snapshot supports auto and lite only (default auto)." },
        include_domains: { type: "array", items: { type: "string" } },
        exclude_domains: { type: "array", items: { type: "string" } },
        content: { type: "string", enum: ["highlights", "text", "both", "none"], description: "Content to return from the stored version (default highlights)" },
        max_characters: maxCharsProp,
      },
      required: ["snapshot_as_of"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];

function contentsOption(args, defText) {
  const include = boolArg(args, "include_text", defText);
  if (!include) return undefined;
  return { text: { maxCharacters: intArg(args, "max_characters", 4000, 100, MAX_TEXT_CHARS) } };
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

function trimResults(results, extra = []) {
  if (!Array.isArray(results)) return [];
  return results.map((r) => pick(r ?? {}, ["id", "title", "url", "publishedDate", "author", "score", "text", "summary", ...extra]));
}

function snapshotContents(args) {
  const mode = enumArg(args, "content", ["highlights", "text", "both", "none"]) ?? "highlights";
  const c = {};
  if (mode === "text" || mode === "both") c.text = { maxCharacters: intArg(args, "max_characters", 4000, 100, MAX_TEXT_CHARS) };
  if (mode === "highlights" || mode === "both") c.highlights = true;
  return c;
}

function buildSnapshotRequest(args, defN) {
  const snapshotAsOf = snapshotAsOfArg(args);
  const hasQuery = args.query !== undefined && args.query !== null;
  const hasList = (args.ids !== undefined && args.ids !== null) || (args.urls !== undefined && args.urls !== null);
  if (hasQuery === hasList) throw new InputError("provide either 'query', or exactly one of 'ids' or 'urls'");
  const contents = snapshotContents(args);
  if (hasQuery) {
    const body = { query: str(args, "query", { required: true }), numResults: intArg(args, "num_results", defN, 1, MAX_RESULTS) };
    const type = enumArg(args, "type", ["auto", "lite"]);
    if (type) body.type = type;
    const inc = domainList(args, "include_domains"); if (inc) body.includeDomains = inc;
    const exc = domainList(args, "exclude_domains"); if (exc) body.excludeDomains = exc;
    body.contents = { ...contents, snapshotAsOf };
    return { path: "/search", body, shape: (j) => ({ mode: "search", snapshot_as_of: snapshotAsOf, results: trimResults(j.results, ["highlights"]), warnings: Array.isArray(j.warnings) ? j.warnings : undefined }) };
  }
  for (const k of ["num_results", "type", "include_domains", "exclude_domains"]) {
    if (args[k] !== undefined && args[k] !== null) throw new InputError("'" + k + "' applies only to query mode");
  }
  const body = { ...idOrUrlList(args), ...contents, snapshotAsOf };
  return { path: "/contents", body, shape: (j) => ({ mode: "contents", snapshot_as_of: snapshotAsOf, results: trimResults(j.results, ["highlights"]), statuses: Array.isArray(j.statuses) ? j.statuses.map((s) => pick(s ?? {}, ["id", "status", "source", "error"])) : undefined }) };
}

export function buildRequest(name, args) {
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) throw new InputError("arguments must be an object");
  const defN = envInt("EXA_DEFAULT_NUM_RESULTS", 5, 1, MAX_RESULTS);
  switch (name) {
    case "exa_search": {
      const body = { query: str(args, "query", { required: true }), numResults: intArg(args, "num_results", defN, 1, MAX_RESULTS) };
      const type = enumArg(args, "type", ["auto", "neural", "fast", "instant", "deep"]);
      if (type) body.type = type;
      const cat = enumArg(args, "category", ["company", "research paper", "news", "pdf", "github", "personal site", "financial report", "people"]);
      if (cat) body.category = cat;
      const inc = domainList(args, "include_domains"); if (inc) body.includeDomains = inc;
      const exc = domainList(args, "exclude_domains"); if (exc) body.excludeDomains = exc;
      const sd = dateArg(args, "start_published_date"); if (sd) body.startPublishedDate = sd;
      const ed = dateArg(args, "end_published_date"); if (ed) body.endPublishedDate = ed;
      const c = contentsOption(args, true); if (c) body.contents = c;
      return { path: "/search", body, shape: (j) => ({ results: trimResults(j.results) }) };
    }
    case "exa_get_contents": {
      const body = { ...idOrUrlList(args), text: { maxCharacters: intArg(args, "max_characters", 4000, 100, MAX_TEXT_CHARS) } };
      return { path: "/contents", body, shape: (j) => ({ results: trimResults(j.results), statuses: Array.isArray(j.statuses) ? j.statuses.map((s) => pick(s ?? {}, ["id", "status", "error"])) : undefined }) };
    }
    case "exa_find_similar": {
      const body = { url: checkPublicHttpUrl(args.url), numResults: intArg(args, "num_results", defN, 1, MAX_RESULTS) };
      const ex = boolArg(args, "exclude_source_domain", undefined); if (ex !== undefined) body.excludeSourceDomain = ex;
      const c = contentsOption(args, true); if (c) body.contents = c;
      return { path: "/findSimilar", body, shape: (j) => ({ results: trimResults(j.results) }) };
    }
    case "exa_snapshot_search":
      return buildSnapshotRequest(args, defN);
    case "exa_answer": {
      const body = { query: str(args, "query", { required: true }), text: boolArg(args, "include_text", false) };
      return { path: "/answer", body, shape: (j) => ({ answer: j.answer, citations: trimResults(j.citations) }) };
    }
    default:
      return null;
  }
}

export async function callExa(path, body, { fetchImpl = globalThis.fetch, apiKey = process.env.EXA_API_KEY, base = process.env.EXA_API_BASE_FOR_TESTS || EXA_BASE } = {}) {
  if (!apiKey || !String(apiKey).trim() || apiKey === "your_exa_api_key_here") {
    return { ok: false, error: "EXA_API_KEY is not set. Add it to the MCP client configuration for this server." };
  }
  const timeout = envInt("EXA_TIMEOUT_MS", 20000, 1000, 60000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetchImpl(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", "accept": "application/json", "x-api-key": apiKey },
      body: JSON.stringify(body),
      // Never follow redirects, so the x-api-key header is never forwarded to another address (ELM2-05).
      redirect: "manual",
      signal: ctrl.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, error: "Exa API returned a redirect (HTTP " + res.status + "), which is not followed" };
    }
    const raw = await res.text();
    if (!res.ok) {
      let msg = "";
      try { const j = JSON.parse(raw); msg = typeof j.error === "string" ? j.error : (j.message ?? ""); } catch {}
      const hint = res.status === 401 ? " (check EXA_API_KEY)" : res.status === 403 && /SNAPSHOT_NOT_ON_PLAN/.test(raw) ? " (Exa Snapshot is not included on this Exa plan)" : res.status === 402 ? " (Exa credits exhausted)" : res.status === 429 ? " (rate limited, retry later)" : "";
      return { ok: false, error: "Exa API returned HTTP " + res.status + hint + (msg ? ": " + String(msg).slice(0, 300) : "") };
    }
    try { return { ok: true, json: JSON.parse(raw) }; } catch { return { ok: false, error: "Exa API returned a response that is not JSON" }; }
  } catch (e) {
    if (e && e.name === "AbortError") return { ok: false, error: "Exa API request timed out after " + timeout + " ms" };
    return { ok: false, error: "Could not reach the Exa API: " + String(e && e.message ? e.message : e).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

function toolResult(obj, isError = false) {
  let text = JSON.stringify(obj, null, 2);
  if (text.length > MAX_OUTPUT_CHARS) text = text.slice(0, MAX_OUTPUT_CHARS) + "\n... output truncated";
  return { content: [{ type: "text", text }], isError };
}

export async function handleMessage(msg, opts = {}) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
    return { jsonrpc: "2.0", id: msg && msg.id !== undefined ? msg.id : null, error: { code: -32600, message: "Invalid Request" } };
  }
  const isNotification = msg.id === undefined || msg.id === null;
  const reply = (result) => (isNotification ? null : { jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => (isNotification ? null : { jsonrpc: "2.0", id: msg.id, error: { code, message } });

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params && msg.params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[1];
      return reply({ protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const p = msg.params || {};
      let req;
      try { req = buildRequest(p.name, p.arguments); } catch (e) {
        if (e instanceof InputError) return reply(toolResult({ error: "Invalid input: " + e.message }, true));
        throw e;
      }
      if (!req) return fail(-32602, "Unknown tool: " + String(p.name));
      const r = await callExa(req.path, req.body, opts);
      if (!r.ok) return reply(toolResult({ error: r.error }, true));
      const shaped = req.shape(r.json || {});
      for (const k of Object.keys(shaped)) if (shaped[k] === undefined) delete shaped[k];
      return reply(toolResult({ tool: p.name, source: "exa", ...shaped }));
    }
    default:
      if (typeof msg.method === "string" && msg.method.startsWith("notifications/")) return null;
      return fail(-32601, "Method not found: " + String(msg.method));
  }
}

export function startStdio(input = process.stdin, output = process.stdout) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let queue = Promise.resolve();
  rl.on("line", (line) => { queue = queue.then(() => handleLine(line)); });
  const handleLine = async (line) => {
    const t = line.trim();
    if (!t) return;
    let msg;
    try { msg = JSON.parse(t); } catch {
      output.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
      return;
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    for (const m of batch) {
      let res;
      try { res = await handleMessage(m); } catch (e) {
        res = m && m.id !== undefined ? { jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error" } } : null;
      }
      if (res) output.write(JSON.stringify(res) + "\n");
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startStdio();
