#!/usr/bin/env node
// benchmark-tokens.mjs: zero-dependency token-savings benchmark for exa-local-mcp.
// Compares, for real public developer docs pages fetched live:
//   1. raw HTML as downloaded
//   2. visible text after stripping markup
//   3. a focused structured extract (offline mode) or Exa highlights/summary (live Exa mode)
// Token counts are estimates, not tokenizer output: "chars/4" is Math.ceil(chars / 4),
// and "words" is Math.ceil(word_count * 1.3). Optional OLLAMA_HOST mode asks a local
// Ollama model for its own prompt_eval_count.
// Node.js 18 or newer. Nothing is sent anywhere except the listed page URLs, api.exa.ai
// (only when EXA_API_KEY is set) and OLLAMA_HOST (only when set).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");

export const DEFAULT_URLS = [
  "https://nodejs.org/api/fs.html",
  "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map",
  "https://www.typescriptlang.org/docs/handbook/2/everyday-types.html",
  "https://docs.python.org/3/library/json.html",
  "https://www.sqlite.org/lang_select.html",
];

const UA = "exa-local-mcp-benchmark/1.1.0 (+https://github.com/MikeysMolecules/exa-local-mcp)";
const FETCH_TIMEOUT_MS = 30000;
const MAX_BYTES = 8 * 1024 * 1024;
const EXTRACT_MAX_CHARS = 2500;

export function estimateTokens(text) {
  const chars = text.length;
  const words = (text.match(/\S+/g) || []).length;
  return { chars, bytes: Buffer.byteLength(text, "utf8"), tokens_chars4: Math.ceil(chars / 4), tokens_words: Math.ceil(words * 1.3) };
}

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "(c)", mdash: "-", ndash: "-", hellip: "...", rarr: "->", larr: "<-" };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m; } catch { return m; }
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

// Linear HTML scanning helpers (ELM2-02). Every scan below moves forward only, so the
// total work is O(n) in the page size even on hostile markup such as long runs of "<".
function asciiLower(s) {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

function isNameChar(c) {
  return c !== undefined && /[a-z0-9_]/.test(c);
}

function isSpace(c) {
  return c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v";
}

// "<!--" ... "-->". An unclosed comment is left as is, like the old non-matching regex.
function stripComments(s) {
  if (!s.includes("<!--")) return s;
  const parts = [];
  let i = 0;
  for (;;) {
    const a = s.indexOf("<!--", i);
    if (a === -1) break;
    const b = s.indexOf("-->", a + 4);
    if (b === -1) break;
    parts.push(s.slice(i, a), " ");
    i = b + 3;
  }
  parts.push(s.slice(i));
  return parts.join("");
}

// Finds the next "<name" (any of names) at or after "from" whose tag name ends there.
// Returns { start, name, end } where end is just after the name, or null.
// Per document, remember tag names that do not occur again after a position, so a missing
// name such as "section" is not rescanned to the end on every later call (keeps scans linear).
let openTagCacheDoc = null;
let openTagMissing = new Map();

function findOpenTag(lower, names, from) {
  if (openTagCacheDoc !== lower) { openTagCacheDoc = lower; openTagMissing = new Map(); }
  let best = null;
  for (const name of names) {
    const miss = openTagMissing.get(name);
    if (miss !== undefined && from >= miss) continue;
    const needle = "<" + name;
    let i = from;
    let found = false;
    while (i < lower.length) {
      const at = lower.indexOf(needle, i);
      if (at === -1) break;
      if (best && at > best.start) { found = true; break; }
      if (!isNameChar(lower[at + needle.length])) {
        if (!best || at < best.start) best = { start: at, name, end: at + needle.length };
        found = true;
        break;
      }
      i = at + 1;
    }
    if (!found) openTagMissing.set(name, from);
  }
  return best;
}

// Finds "</name" followed by ">" at or after "from". Returns the index of "<", or -1.
function findCloseTag(lower, names, from) {
  let i = from;
  while (i < lower.length) {
    const lt = lower.indexOf("</", i);
    if (lt === -1) return -1;
    for (const name of names) {
      if (lower.startsWith(name + ">", lt + 2)) return lt;
    }
    i = lt + 1;
  }
  return -1;
}

// Removes <script>...<\/script> and the other listed raw text elements, like
// /<(a|b)\b[^>]*>[\s\S]*?<\/\1>/gi, but with forward only scans. An element with no
// closing tag is left in place (its tags are stripped later).
function stripElements(s, names) {
  const lower = asciiLower(s);
  const parts = [];
  const noClose = new Set();
  let i = 0;
  let from = 0;
  for (;;) {
    const open = findOpenTag(lower, names, from);
    if (!open) break;
    const gt = lower.indexOf(">", open.end);
    if (gt === -1) break;
    if (noClose.has(open.name)) { from = open.start + 1; continue; }
    const close = findCloseTag(lower, [open.name], gt + 1);
    if (close === -1) { noClose.add(open.name); from = open.start + 1; continue; }
    parts.push(s.slice(i, open.start), " ");
    i = close + open.name.length + 3;
    from = i;
  }
  parts.push(s.slice(i));
  return parts.join("");
}

const BLOCK_CLOSE = new Set(["p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "pre", "section", "article", "br", "blockquote", "dt", "dd", "table", "ul", "ol"]);

// Replaces closing block tags with a newline, <br>, <br/> and <br /> with a newline, and
// every other complete tag with a space. A tag is "<", one or more characters other than
// "<" and ">", then ">" (the bounded form of the old <[^>]+>), so a stray "<" is kept.
function stripTags(s) {
  if (!s.includes("<")) return s;
  const parts = [];
  let i = 0;
  let copied = 0;
  let changed = false;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt === -1) break;
    const gt = s.indexOf(">", lt + 1);
    if (gt === -1) break;
    const nextLt = s.indexOf("<", lt + 1);
    if ((nextLt !== -1 && nextLt < gt) || gt === lt + 1) {
      // Not a complete tag before the next "<": keep the "<" as text.
      i = lt + 1;
      continue;
    }
    const inner = asciiLower(s.slice(lt + 1, gt));
    let rep = " ";
    if (inner[0] === "/" && BLOCK_CLOSE.has(inner.slice(1))) rep = "\n";
    else if (inner.startsWith("br")) {
      let k = 2;
      while (k < inner.length && isSpace(inner[k])) k++;
      if (k === inner.length || (inner[k] === "/" && k === inner.length - 1)) rep = "\n";
    }
    parts.push(s.slice(copied, lt), rep);
    copied = gt + 1;
    changed = true;
    i = gt + 1;
  }
  if (!changed) return s;
  parts.push(s.slice(copied));
  return parts.join("");
}

export function htmlToVisibleText(html) {
  let s = String(html);
  s = stripComments(s);
  s = stripElements(s, ["script", "style", "noscript", "svg", "template", "iframe"]);
  s = stripTags(s);
  s = decodeEntities(s);
  s = s.replace(/[ \t\r\f\v]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{2,}/g, "\n");
  return s.trim();
}

// Pick the element that holds the page content. Docs sites differ: some use <main> or
// <article>, others a content container. Choose the candidate with the most heading text,
// and do not drop <header>, because some docs put the article title and intro inside it.

// End of the open tag that starts at "start": index of its ">", or -1 when a "<" or the
// end of input comes first.
function openTagEnd(lower, start) {
  let j = start + 1;
  while (j < lower.length && lower[j] !== "<" && lower[j] !== ">") j++;
  if (j < lower.length && lower[j] === ">") return j;
  // -2 means another "<" came first, so a later tag may still close. -1 means the document ends with no ">".
  return j < lower.length ? -2 : -1;
}

function innerOfTag(html, lower, names, accept, closeName) {
  let from = 0;
  for (;;) {
    const open = findOpenTag(lower, names, from);
    if (!open) return null;
    const gt = openTagEnd(lower, open.start);
    if (gt === -1) return null;
    if (gt !== -2 && (!accept || accept(lower.slice(open.end, gt)))) {
      const start = gt + 1;
      const close = lower.lastIndexOf("</" + (closeName || open.name) + ">");
      return close > start ? html.slice(start, close) : html.slice(start);
    }
    from = open.start + 1;
  }
}

const CONTENT_IDS = ["content", "main-content", "main_content", "doc-content", "content-wrapper"];

// Same as /\bid=["']?(content|...)["'\s>]/ on the attribute text, scanned linearly.
function hasContentId(attrs) {
  let i = 0;
  while (i < attrs.length) {
    const at = attrs.indexOf("id", i);
    if (at === -1) return false;
    i = at + 2;
    if (at > 0 && isNameChar(attrs[at - 1])) continue;
    if (attrs[at + 2] !== "=") continue;
    let k = at + 3;
    if (attrs[k] === '"' || attrs[k] === "'") k++;
    for (const id of CONTENT_IDS) {
      if (!attrs.startsWith(id, k)) continue;
      const after = attrs[k + id.length];
      if (after === undefined || after === '"' || after === "'" || isSpace(after)) return true;
    }
  }
  return false;
}

const HEADINGS = ["h1", "h2", "h3", "h4"];

function headingScore(fragment) {
  const lower = asciiLower(fragment);
  let n = 0;
  let from = 0;
  while (from < lower.length) {
    const open = findOpenTag(lower, HEADINGS, from);
    if (!open) break;
    const gt = lower.indexOf(">", open.end);
    if (gt === -1) break;
    const close = findCloseTag(lower, HEADINGS, gt + 1);
    if (close === -1) break;
    let e = close + 2;
    while (e < lower.length && lower[e] !== ">") e++;
    n += htmlToVisibleText(fragment.slice(gt + 1, close)).length + 20;
    from = e + 1;
  }
  return n;
}

export function mainRegion(html) {
  const lower = asciiLower(html);
  const candidates = [
    innerOfTag(html, lower, ["main"]),
    innerOfTag(html, lower, ["article"]),
    innerOfTag(html, lower, ["div", "section"], hasContentId, "div"),
    innerOfTag(html, lower, ["body"]),
  ].filter((c) => c && c.length > 200);
  let best = html;
  let bestScore = -1;
  for (const c of candidates) {
    const cleaned = stripElements(c, ["nav", "footer", "aside"]);
    const score = headingScore(cleaned);
    if (score > bestScore) { bestScore = score; best = cleaned; }
  }
  return best;
}

function titleText(html) {
  const lower = asciiLower(html);
  let from = 0;
  for (;;) {
    const open = findOpenTag(lower, ["title"], from);
    if (!open) return "";
    const gt = lower.indexOf(">", open.end);
    if (gt === -1) return "";
    const close = findCloseTag(lower, ["title"], gt + 1);
    // No closing tag after this opener means no later opener has one either.
    if (close === -1) return "";
    return decodeEntities(html.slice(gt + 1, close)).replace(/\s+/g, " ").trim();
  }
}

const BLOCK_TAGS = [0, 1, 2, 3, 4, 5, 6];

// Block tags in document order: { close, tag, start, end }.
function blockEvents(region, lower) {
  // Flat typed arrays instead of one object per tag, so pages with hundreds of thousands of
  // block tags do not spend most of the time allocating. Tag codes: 0-3 = h1-h4, 4 = p, 5 = pre, 6 = li.
  let cap = 1024;
  let starts = new Int32Array(cap);
  let ends = new Int32Array(cap);
  let tags = new Uint8Array(cap);
  let closes = new Uint8Array(cap);
  let n = 0;
  const grow = () => {
    cap *= 2;
    const s2 = new Int32Array(cap); s2.set(starts); starts = s2;
    const e2 = new Int32Array(cap); e2.set(ends); ends = e2;
    const t2 = new Uint8Array(cap); t2.set(tags); tags = t2;
    const c2 = new Uint8Array(cap); c2.set(closes); closes = c2;
  };
  let i = 0;
  while (i < lower.length) {
    const lt = lower.indexOf("<", i);
    if (lt === -1) break;
    i = lt + 1;
    let k = lt + 1;
    const close = lower.charCodeAt(k) === 47;
    if (close) k++;
    const c0 = lower.charCodeAt(k);
    let tag = -1;
    let len = 0;
    if (c0 === 104) {
      const d = lower.charCodeAt(k + 1);
      if (d >= 49 && d <= 52) { tag = d - 49; len = 2; }
    } else if (c0 === 112) {
      if (lower.charCodeAt(k + 1) === 114 && lower.charCodeAt(k + 2) === 101) { tag = 5; len = 3; }
      else { tag = 4; len = 1; }
    } else if (c0 === 108 && lower.charCodeAt(k + 1) === 105) { tag = 6; len = 2; }
    if (tag === -1) continue;
    if (isNameChar(lower[k + len])) continue;
    const gt = lower.indexOf(">", k + len);
    if (gt === -1) break;
    if (n === cap) grow();
    starts[n] = lt;
    ends[n] = gt + 1;
    tags[n] = tag;
    closes[n] = close ? 1 : 0;
    n++;
    i = gt + 1;
  }
  return { starts, ends, tags, closes, n };
}

// Deterministic structured extract: page title, then headings with the first paragraph
// or code block under each, in document order, capped at EXTRACT_MAX_CHARS.
export function structuredExtract(html, maxChars = EXTRACT_MAX_CHARS) {
  const title = titleText(html);
  const region = stripElements(stripComments(mainRegion(html)), ["script", "style", "noscript", "svg", "template"]);
  // Scan block tags in document order. A block ends at its own closing tag, or at the next
  // block tag when the markup leaves it unclosed (some docs generators omit </p>).
  const out = [];
  if (title) out.push("# " + title);
  let pendingHeading = false;
  let afterHeadingTaken = false;
  const events = blockEvents(region, asciiLower(region));
  // For each opening block, find where it stops by looking ahead. nextStop[j] is the first
  // event at or after j that ends a block for any reason other than a matching close tag,
  // and nextClose[tag] is the next closing event of that tag. Both are precomputed from the
  // end, so the whole pass is linear even with hundreds of thousands of block tags.
  const n = events.n;
  const nextStop = new Int32Array(n + 1).fill(n);
  const nextClose = {};
  for (const t of BLOCK_TAGS) nextClose[t] = new Int32Array(n + 1).fill(n);
  for (let j = n - 1; j >= 0; j--) {
    const close = events.closes[j];
    const tag = events.tags[j];
    const stops = !close || tag === 6 || tag === 5;
    nextStop[j] = stops ? j : nextStop[j + 1];
    for (const t of BLOCK_TAGS) nextClose[t][j] = close && tag === t ? j : nextClose[t][j + 1];
  }
  for (let i = 0; i < n; i++) {
    if (events.closes[i]) continue;
    const tag = events.tags[i];
    const j = Math.min(nextStop[i + 1], nextClose[tag][i + 1]);
    const stop = j < n ? events.starts[j] : region.length;
    // Empty or whitespace only slices need no HTML parsing. Skipping them avoids one
    // parser call per tag on pages with hundreds of thousands of block tags.
    // Paragraph and code text is only used for the first non empty one after a heading,
    // so skip extracting it otherwise.
    const isHeading = tag <= 3;
    if (!isHeading && !(pendingHeading && !afterHeadingTaken && (tag === 4 || tag === 5))) continue;
    const raw = region.slice(events.ends[i], stop);
    const text = raw.trim() === "" ? "" : (!raw.includes("<") && !raw.includes("&") ? raw : htmlToVisibleText(raw)).replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (isHeading) {
      const level = tag + 1;
      out.push("\n" + "#".repeat(level) + " " + text.replace(/\s*[#¶]+$/, ""));
      pendingHeading = true;
      afterHeadingTaken = false;
    } else {
      out.push(tag === 5 ? text.slice(0, 300) : text.slice(0, 400));
      afterHeadingTaken = true;
    }
  }
  let text = out.join("\n").trim();
  if (text.length > maxChars) text = text.slice(0, maxChars).replace(/\s+\S*$/, "") + " ...";
  return text;
}

// Host checks for page downloads (ELM2-01). The URL parser has already normalized decimal,
// hex, octal, and short IPv4 forms to dotted quads, and IPv4 mapped IPv6 to hex groups.
function parseIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((x) => x <= 255) ? o : null;
}

function isNonPublicIpv4(o) {
  const [a, b, c] = o;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true; // this network, private, loopback, multicast, reserved, broadcast
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link local and cloud metadata
  if (a === 168 && b === 63 && c === 129 && o[3] === 16) return true; // Azure WireServer 168.63.129.16
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol assignments, TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  return false;
}

// Expands an IPv6 literal (without brackets) into 8 hextets, or null if it is not valid.
function parseIpv6(host) {
  let h = host;
  const zone = h.indexOf("%");
  if (zone !== -1) h = h.slice(0, zone);
  if (!h.includes(":")) return null;
  let tail = [];
  const lastColon = h.lastIndexOf(":");
  const rest = h.slice(lastColon + 1);
  if (rest.includes(".")) {
    const v4 = parseIpv4(rest);
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    h = h.slice(0, lastColon + 1) + "0:0";
  }
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const toGroups = (part) => (part === "" ? [] : part.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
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
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g))) return null;
  if (rest.includes(".")) { groups[6] = tail[0]; groups[7] = tail[1]; }
  return groups;
}

function isNonPublicIpv6(g) {
  const first5Zero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  const embedded = (hi, lo) => isNonPublicIpv4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  if (g.every((x) => x === 0)) return true; // ::
  if (first5Zero && g[5] === 0 && g[6] === 0 && g[7] === 1) return true; // ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // deprecated site local fec0::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (first5Zero && g[5] === 0xffff) return embedded(g[6], g[7]); // IPv4 mapped ::ffff:0:0/96
  if (first5Zero && g[5] === 0 && (g[6] !== 0 || g[7] > 1)) return embedded(g[6], g[7]); // deprecated IPv4 compatible
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return embedded(g[6], g[7]); // IPv4 translated ::ffff:0:0:0/96
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return embedded(g[6], g[7]); // NAT64 64:ff9b::/96
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true; // local use NAT64 64:ff9b:1::/48
  if (g[0] === 0x2002) return embedded(g[1], g[2]); // 6to4 2002::/16
  if (g[0] === 0x2001 && g[1] === 0) return embedded(g[6] ^ 0xffff, g[7] ^ 0xffff); // Teredo 2001::/32
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

export function isNonPublicHost(hostname) {
  let host = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "local" || host.endsWith(".local") || host === "internal" || host.endsWith(".internal")) return true;
  if (host === "home.arpa" || host.endsWith(".home.arpa")) return true;
  const v4 = parseIpv4(host);
  if (v4) return isNonPublicIpv4(v4);
  if (host.includes(":")) {
    const v6 = parseIpv6(host);
    return v6 ? isNonPublicIpv6(v6) : true;
  }
  if (!host.includes(".")) return true; // single label names are not public
  return false;
}

// The abort timer stays active until the caller has finished reading the body (ELM2-03).
// Callers must call done() in a finally block after the body read.
async function fetchWithTimeout(url, init = {}, timeout = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const done = () => clearTimeout(timer);
  // Redirects are not followed automatically. Page redirects are followed by fetchPage only after the next address passes the same checks.
  try {
    const res = await fetch(url, { ...init, redirect: "manual", signal: ctrl.signal });
    return { res, done };
  } catch (e) {
    done();
    throw e;
  }
}

async function discardBody(res) {
  try { if (res.body) await res.body.cancel(); } catch {}
}

// Reads the body with a hard byte cap enforced while streaming (ELM2-06).
async function readBodyCapped(res, maxBytes) {
  const declared = res.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > maxBytes) {
    await discardBody(res);
    throw new Error("page larger than " + maxBytes + " bytes");
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw new Error("page larger than " + maxBytes + " bytes");
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}

async function readTextCapped(res, maxBytes) {
  return (await readBodyCapped(res, maxBytes)).toString("utf8");
}

// Page downloads are limited to http and https on port 80 or 443, with no user name or password in the address,
// and only to public hosts. Private, loopback, link local, metadata, and other non public hosts are rejected,
// including on every redirect.
export function assertAllowedPageUrl(value) {
  let u;
  try { u = new URL(value); } catch { throw new Error("not a valid page address"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("only http and https page addresses are allowed");
  if (u.username || u.password) throw new Error("page addresses with a user name or password are not allowed");
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  if (port !== "80" && port !== "443") throw new Error("only port 80 or port 443 is allowed for page addresses");
  if (isNonPublicHost(u.hostname)) throw new Error("only public page hosts are allowed");
  return u;
}

const MAX_REDIRECTS = 5;
const MAX_API_BYTES = 32 * 1024 * 1024;

export async function fetchPage(url) {
  const started = Date.now();
  let current = assertAllowedPageUrl(url).href;
  for (let hop = 0; ; hop++) {
    const { res, done } = await fetchWithTimeout(current, { headers: { "user-agent": UA, accept: "text/html" } });
    try {
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get("location");
        if (location) {
          await discardBody(res);
          if (hop >= MAX_REDIRECTS) throw new Error("page redirected more than " + MAX_REDIRECTS + " times");
          current = assertAllowedPageUrl(new URL(location, current).href).href;
          continue;
        }
      }
      const buf = await readBodyCapped(res, MAX_BYTES);
      return { status: res.status, html: buf.toString("utf8"), ms: Date.now() - started };
    } finally {
      done();
    }
  }
}

async function exaContents(urls, apiKey) {
  const { res, done } = await fetchWithTimeout("https://api.exa.ai/contents", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey },
    body: JSON.stringify({ urls, highlights: true }),
  });
  let body;
  try { body = await readTextCapped(res, MAX_API_BYTES); } finally { done(); }
  if (!res.ok) throw new Error("Exa /contents returned HTTP " + res.status);
  const j = JSON.parse(body);
  const map = new Map();
  for (const r of j.results || []) map.set(String(r.url || r.id).replace(/\/$/, ""), Array.isArray(r.highlights) ? r.highlights.join("\n...\n") : "");
  return map;
}

async function ollamaCount(host, model, prompt) {
  const { res, done } = await fetchWithTimeout(host.replace(/\/$/, "") + "/api/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, prompt, stream: false, options: { num_predict: 1, temperature: 0 } }),
  }, 300000);
  let j;
  try {
    const text = await readTextCapped(res, MAX_API_BYTES);
    if (!res.ok) throw new Error("Ollama returned HTTP " + res.status);
    j = JSON.parse(text);
  } finally { done(); }
  return { prompt_eval_count: j.prompt_eval_count ?? null, prompt_eval_duration_ms: j.prompt_eval_duration ? Math.round(j.prompt_eval_duration / 1e6) : null };
}

function pct(from, to) {
  if (!from) return 0;
  return Math.round(((from - to) / from) * 1000) / 10;
}

function argUrls() {
  const i = process.argv.indexOf("--urls");
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1].split(",").map((s) => s.trim()).filter(Boolean);
  return DEFAULT_URLS;
}

export async function run() {
  const urls = argUrls();
  const exaKey = process.env.EXA_API_KEY && process.env.EXA_API_KEY !== "your_exa_api_key_here" ? process.env.EXA_API_KEY : null;
  const ollamaHost = process.env.OLLAMA_HOST || null;
  const ollamaModel = process.env.OLLAMA_MODEL || "gemma3";
  const mode = exaKey ? "live_exa_contents_highlights" : "offline_html_vs_structured_extract";

  let exaMap = null;
  let exaError = null;
  if (exaKey) {
    try { exaMap = await exaContents(urls, exaKey); } catch (e) { exaError = String(e.message || e); }
  }

  const pages = [];
  for (const url of urls) {
    const row = { url };
    try {
      const p = await fetchPage(url);
      row.http_status = p.status;
      if (p.status !== 200) { row.error = "HTTP " + p.status; pages.push(row); continue; }
      const visible = htmlToVisibleText(p.html);
      let focused;
      let focusedSource;
      if (exaMap) {
        focused = exaMap.get(url.replace(/\/$/, "")) ?? "";
        focusedSource = "exa_highlights";
        if (!focused) { row.note = "Exa returned no highlights for this URL"; }
      } else {
        focused = structuredExtract(p.html);
        focusedSource = "offline_structured_extract";
      }
      row.raw_html = estimateTokens(p.html);
      row.visible_text = estimateTokens(visible);
      row.focused = { source: focusedSource, ...estimateTokens(focused) };
      row.reduction_pct = {
        focused_vs_raw_html_chars4: pct(row.raw_html.tokens_chars4, row.focused.tokens_chars4),
        focused_vs_visible_text_chars4: pct(row.visible_text.tokens_chars4, row.focused.tokens_chars4),
        visible_text_vs_raw_html_chars4: pct(row.raw_html.tokens_chars4, row.visible_text.tokens_chars4),
      };
      if (ollamaHost) {
        try {
          row.ollama = {
            model: ollamaModel,
            raw_html: await ollamaCount(ollamaHost, ollamaModel, p.html),
            visible_text: await ollamaCount(ollamaHost, ollamaModel, visible),
            focused: await ollamaCount(ollamaHost, ollamaModel, focused),
          };
        } catch (e) { row.ollama = { error: String(e.message || e) }; }
      }
    } catch (e) {
      row.error = String(e.message || e);
    }
    pages.push(row);
  }

  const ok = pages.filter((r) => !r.error);
  const sum = (f) => ok.reduce((a, r) => a + f(r), 0);
  const totals = {
    pages_ok: ok.length,
    pages_failed: pages.length - ok.length,
    raw_html_chars: sum((r) => r.raw_html.chars),
    raw_html_tokens_chars4: sum((r) => r.raw_html.tokens_chars4),
    raw_html_tokens_words: sum((r) => r.raw_html.tokens_words),
    visible_text_chars: sum((r) => r.visible_text.chars),
    visible_text_tokens_chars4: sum((r) => r.visible_text.tokens_chars4),
    visible_text_tokens_words: sum((r) => r.visible_text.tokens_words),
    focused_chars: sum((r) => r.focused.chars),
    focused_tokens_chars4: sum((r) => r.focused.tokens_chars4),
    focused_tokens_words: sum((r) => r.focused.tokens_words),
  };
  totals.focused_vs_raw_html_reduction_pct_chars4 = pct(totals.raw_html_tokens_chars4, totals.focused_tokens_chars4);
  totals.focused_vs_visible_text_reduction_pct_chars4 = pct(totals.visible_text_tokens_chars4, totals.focused_tokens_chars4);
  totals.visible_text_vs_raw_html_reduction_pct_chars4 = pct(totals.raw_html_tokens_chars4, totals.visible_text_tokens_chars4);

  const result = {
    benchmark: "exa-local-mcp token savings",
    version: "1.1.0",
    generated_at: new Date().toISOString(),
    mode,
    exa_error: exaError ?? undefined,
    ollama: ollamaHost ? { host_set: true, model: ollamaModel } : { host_set: false },
    estimators: {
      tokens_chars4: "Math.ceil(chars / 4), a rough character based estimate",
      tokens_words: "Math.ceil(words * 1.3), a rough word based estimate",
      note: "Estimates only. Real token counts depend on the tokenizer of the model in use. Use OLLAMA_HOST mode for a local model's own prompt_eval_count.",
    },
    focused_definition: exaMap ? "Exa /contents highlights for the URL" : "Offline structured extract: page title plus each heading with the first paragraph or code block under it, capped at " + EXTRACT_MAX_CHARS + " characters",
    pages,
    totals,
  };

  const md = toMarkdown(result);
  const outDir = path.join(root, "benchmarks");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "token-savings-latest.json"), JSON.stringify(result, null, 2) + "\n");
  fs.writeFileSync(path.join(outDir, "token-savings-latest.md"), md);
  process.stdout.write(md);
  return result;
}

export function toMarkdown(r) {
  const t = r.totals;
  const lines = [];
  lines.push("# Token savings benchmark");
  lines.push("");
  lines.push("* Mode: `" + r.mode + "`" + (r.exa_error ? " (Exa request failed: " + r.exa_error + "; focused column fell back to the offline extract)" : ""));
  lines.push("* Generated: " + r.generated_at);
  lines.push("* Focused content: " + r.focused_definition);
  lines.push("* Token estimates: `chars/4` = " + r.estimators.tokens_chars4 + "; `words` = " + r.estimators.tokens_words + ". " + r.estimators.note);
  lines.push("* Local Ollama model mode: " + (r.ollama.host_set ? "on, model " + r.ollama.model : "off (OLLAMA_HOST not set)"));
  lines.push("");
  lines.push("| URL | HTTP | Raw HTML chars | Raw HTML tokens (chars/4) | Visible text chars | Visible text tokens (chars/4) | Focused chars | Focused tokens (chars/4) | Focused vs raw HTML | Focused vs visible text |");
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const p of r.pages) {
    if (p.error) { lines.push("| " + p.url + " | " + (p.http_status ?? "") + " | error: " + p.error + " | | | | | | | |"); continue; }
    lines.push("| " + p.url + " | " + p.http_status + " | " + p.raw_html.chars + " | " + p.raw_html.tokens_chars4 + " | " + p.visible_text.chars + " | " + p.visible_text.tokens_chars4 + " | " + p.focused.chars + " | " + p.focused.tokens_chars4 + " | " + p.reduction_pct.focused_vs_raw_html_chars4 + "% | " + p.reduction_pct.focused_vs_visible_text_chars4 + "% |");
  }
  lines.push("| **Total (" + t.pages_ok + " pages)** | | **" + t.raw_html_chars + "** | **" + t.raw_html_tokens_chars4 + "** | **" + t.visible_text_chars + "** | **" + t.visible_text_tokens_chars4 + "** | **" + t.focused_chars + "** | **" + t.focused_tokens_chars4 + "** | **" + t.focused_vs_raw_html_reduction_pct_chars4 + "%** | **" + t.focused_vs_visible_text_reduction_pct_chars4 + "%** |");
  lines.push("");
  lines.push("Word based estimates (words * 1.3), totals: raw HTML " + t.raw_html_tokens_words + ", visible text " + t.visible_text_tokens_words + ", focused " + t.focused_tokens_words + ".");
  const withO = r.pages.filter((p) => p.ollama && !p.ollama.error);
  if (withO.length) {
    lines.push("");
    lines.push("| URL | Ollama model | Raw HTML prompt tokens | Visible text prompt tokens | Focused prompt tokens |");
    lines.push("|---|---|---:|---:|---:|");
    for (const p of withO) lines.push("| " + p.url + " | " + p.ollama.model + " | " + p.ollama.raw_html.prompt_eval_count + " | " + p.ollama.visible_text.prompt_eval_count + " | " + p.ollama.focused.prompt_eval_count + " |");
  }
  lines.push("");
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((e) => { console.error("benchmark failed: " + (e && e.message ? e.message : e)); process.exit(1); });
}
