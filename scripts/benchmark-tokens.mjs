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

export function htmlToVisibleText(html) {
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  s = s.replace(/<\/(p|div|li|h[1-6]|tr|pre|section|article|br|blockquote|dt|dd|table|ul|ol)>/gi, "\n");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  s = s.replace(/[ \t\r\f\v]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{2,}/g, "\n");
  return s.trim();
}

// Pick the element that holds the page content. Docs sites differ: some use <main> or
// <article>, others a content container. Choose the candidate with the most heading text,
// and do not drop <header>, because some docs put the article title and intro inside it.
function innerOf(html, openRe, tag) {
  const open = openRe.exec(html);
  if (!open) return null;
  const start = open.index + open[0].length;
  const close = html.toLowerCase().lastIndexOf("</" + tag + ">");
  return close > start ? html.slice(start, close) : html.slice(start);
}

function headingScore(fragment) {
  let n = 0;
  for (const m of fragment.matchAll(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/gi)) n += htmlToVisibleText(m[1]).length + 20;
  return n;
}

export function mainRegion(html) {
  const candidates = [
    innerOf(html, /<main\b[^>]*>/i, "main"),
    innerOf(html, /<article\b[^>]*>/i, "article"),
    innerOf(html, /<(div|section)\b[^>]*\bid=["\x27]?(content|main-content|main_content|doc-content|content-wrapper)["\x27\s>][^>]*>/i, "div"),
    innerOf(html, /<body\b[^>]*>/i, "body"),
  ].filter((c) => c && c.length > 200);
  let best = html;
  let bestScore = -1;
  for (const c of candidates) {
    const cleaned = c.replace(/<(nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
    const score = headingScore(cleaned);
    if (score > bestScore) { bestScore = score; best = cleaned; }
  }
  return best;
}

// Deterministic structured extract: page title, then headings with the first paragraph
// or code block under each, in document order, capped at EXTRACT_MAX_CHARS.
export function structuredExtract(html, maxChars = EXTRACT_MAX_CHARS) {
  const titleM = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleM ? decodeEntities(titleM[1]).replace(/\s+/g, " ").trim() : "";
  const region = mainRegion(html).replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  // Scan block tags in document order. A block ends at its own closing tag, or at the next
  // block tag when the markup leaves it unclosed (some docs generators omit </p>).
  const tagRe = /<(\/?)(h[1-4]|p|pre|li)\b[^>]*>/gi;
  const blocks = [];
  const events = [];
  let mm;
  while ((mm = tagRe.exec(region))) events.push({ close: mm[1] === "/", tag: mm[2].toLowerCase(), start: mm.index, end: mm.index + mm[0].length });
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.close) continue;
    let stop = region.length;
    for (let j = i + 1; j < events.length; j++) {
      const n = events[j];
      if (n.close && n.tag === e.tag) { stop = n.start; break; }
      if (!n.close) { stop = n.start; break; }
      if (n.close && (n.tag === "li" || n.tag === "pre") && e.tag !== n.tag) { stop = n.start; break; }
    }
    const text = htmlToVisibleText(region.slice(e.end, stop)).replace(/\s+/g, " ").trim();
    if (text) blocks.push({ tag: e.tag, text });
  }
  const out = [];
  if (title) out.push("# " + title);
  let pendingHeading = false;
  let afterHeadingTaken = false;
  for (const b of blocks) {
    if (/^h[1-4]$/.test(b.tag)) {
      const level = Number(b.tag[1]);
      out.push("\n" + "#".repeat(level) + " " + b.text.replace(/\s*[#¶]+$/, ""));
      pendingHeading = true;
      afterHeadingTaken = false;
      continue;
    }
    if (pendingHeading && !afterHeadingTaken && (b.tag === "p" || b.tag === "pre")) {
      out.push(b.tag === "pre" ? b.text.slice(0, 300) : b.text.slice(0, 400));
      afterHeadingTaken = true;
    }
  }
  let text = out.join("\n").trim();
  if (text.length > maxChars) text = text.slice(0, maxChars).replace(/\s+\S*$/, "") + " ...";
  return text;
}

async function fetchWithTimeout(url, init = {}, timeout = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  // Redirects are not followed automatically. Page redirects are followed by fetchPage only after the next address passes the same checks.
  try { return await fetch(url, { ...init, redirect: "manual", signal: ctrl.signal }); } finally { clearTimeout(t); }
}

// Page downloads are limited to http and https on port 80 or 443, with no user name or password in the address.
export function assertAllowedPageUrl(value) {
  let u;
  try { u = new URL(value); } catch { throw new Error("not a valid page address"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("only http and https page addresses are allowed");
  if (u.username || u.password) throw new Error("page addresses with a user name or password are not allowed");
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  if (port !== "80" && port !== "443") throw new Error("only port 80 or port 443 is allowed for page addresses");
  return u;
}

const MAX_REDIRECTS = 5;

async function fetchPage(url) {
  const started = Date.now();
  let current = assertAllowedPageUrl(url).href;
  let res;
  for (let hop = 0; ; hop++) {
    res = await fetchWithTimeout(current, { headers: { "user-agent": UA, accept: "text/html" } });
    if (![301, 302, 303, 307, 308].includes(res.status)) break;
    const location = res.headers.get("location");
    if (!location) break;
    if (hop >= MAX_REDIRECTS) throw new Error("page redirected more than " + MAX_REDIRECTS + " times");
    current = assertAllowedPageUrl(new URL(location, current).href).href;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error("page larger than " + MAX_BYTES + " bytes");
  return { status: res.status, html: buf.toString("utf8"), ms: Date.now() - started };
}

async function exaContents(urls, apiKey) {
  const res = await fetchWithTimeout("https://api.exa.ai/contents", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey },
    body: JSON.stringify({ urls, highlights: true }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error("Exa /contents returned HTTP " + res.status);
  const j = JSON.parse(body);
  const map = new Map();
  for (const r of j.results || []) map.set(String(r.url || r.id).replace(/\/$/, ""), Array.isArray(r.highlights) ? r.highlights.join("\n...\n") : "");
  return map;
}

async function ollamaCount(host, model, prompt) {
  const res = await fetchWithTimeout(host.replace(/\/$/, "") + "/api/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, prompt, stream: false, options: { num_predict: 1, temperature: 0 } }),
  }, 300000);
  if (!res.ok) throw new Error("Ollama returned HTTP " + res.status);
  const j = await res.json();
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
