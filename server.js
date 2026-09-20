#!/usr/bin/env node
/* Spider-Bot Mark Two — local research backend.
   Zero dependencies. Node 18+.   node server.js   →  http://localhost:7777
   -------------------------------------------------------------------------
   Pipeline: plan → search → fetch → extract → cross-examine → write
   The rule that governs everything: a claim with no verifiable verbatim quote
   is never stored. Quotes are checked against the fetched text, not trusted.  */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const DIR   = path.dirname(fileURLToPath(import.meta.url));
const DATA  = process.env.DATA_DIR || path.join(DIR, "data");   // point at a volume when deployed
const PAGES = path.join(DATA, "pages");
const PORT  = Number(process.env.PORT || 7777);

try { for (const d of [DATA, PAGES]) fs.mkdirSync(d, { recursive: true }); } catch (e) { console.warn("cannot create " + DATA + " — " + e.code); }

/* ══════════════════════════ config ══════════════════════════ */

const CFG_PATH = path.join(DIR, "config.json");
const DEFAULT_CFG = {
  _comment: "Keys are optional. Jina page-reading works with no key at all.",
  jinaKey: "", tavilyKey: "", linkupKey: "", serperKey: "",
  geminiKey: "", mistralKey: "", groqKey: "",
  planModel:    { provider: "gemini",  model: "gemini-2.5-flash" },
  extractModel: { provider: "gemini",  model: "gemini-2.5-flash" },
  writeModel:   { provider: "gemini",  model: "gemini-2.5-flash" },
  bangladeshLeg: false
};
if (!fs.existsSync(CFG_PATH)) fs.writeFileSync(CFG_PATH, JSON.stringify(DEFAULT_CFG, null, 2));
let CFG = { ...DEFAULT_CFG, ...JSON.parse(fs.readFileSync(CFG_PATH, "utf8")) };
for (const k of ["jinaKey","tavilyKey","linkupKey","serperKey","geminiKey","mistralKey","groqKey"]) {
  const env = process.env[k.replace(/Key$/, "").toUpperCase() + "_API_KEY"];
  if (env) CFG[k] = env;
}
// Hosts with a read-only filesystem must degrade, not crash. Keys still work
// from the environment there; only remembering new ones fails.
let cfgWritable = true;
const saveCfg = () => {
  try { fs.writeFileSync(CFG_PATH, JSON.stringify(CFG, null, 2)); }
  catch (e) { if (cfgWritable) console.warn("config.json is not writable (" + e.code + ") — set keys as environment variables instead."); cfgWritable = false; }
};

/* ══════════════════════════ store ══════════════════════════ */
/* JSON on disk. Deliberately not SQLite: zero install, zero version risk.
   Swap in node:sqlite if the corpus ever outgrows memory.                   */

const DB_PATH = path.join(DATA, "corpus.json");
const blank = () => ({ runs: [], documents: [], claims: [], links: [], reports: [] });
let DB = fs.existsSync(DB_PATH) ? JSON.parse(fs.readFileSync(DB_PATH, "utf8")) : blank();
for (const k of Object.keys(blank())) DB[k] ||= [];

let saveTimer = null;
let dbWritable = true;
function save() {                       // debounced — the pipeline writes constantly
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(DB_PATH, JSON.stringify(DB)); }
    catch (e) { if (dbWritable) console.warn("corpus is not writable (" + e.code + ") at " + DATA + " — set DATA_DIR to a writable volume."); dbWritable = false; }
  }, 400);
}
const uid = (p) => p + Math.random().toString(36).slice(2, 10);
const hash = (s) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 20);
const docByUrl = (u) => DB.documents.find((d) => d.url === u);

/* ══════════════════════════ rate limiting ══════════════════════════ */
/* Gemini's 10 req/min binds long before its 250k tokens/min does, so the
   limiter is per-provider and requests queue rather than fail.              */

class Limiter {
  constructor(rpm, concurrency = 8) {
    this.interval = 60000 / rpm; this.concurrency = concurrency;
    this.last = 0; this.active = 0; this.q = [];
  }
  run(fn) {
    return new Promise((res, rej) => { this.q.push({ fn, res, rej }); this.#pump(); });
  }
  #pump() {
    if (!this.q.length || this.active >= this.concurrency) return;
    const wait = Math.max(0, this.last + this.interval - Date.now());
    setTimeout(() => {
      const job = this.q.shift(); if (!job) return;
      this.last = Date.now(); this.active++;
      Promise.resolve().then(job.fn).then(job.res, job.rej)
        .finally(() => { this.active--; this.#pump(); });
      this.#pump();
    }, wait);
  }
}
const LIM = {
  gemini:  new Limiter(10,  3),
  mistral: new Limiter(55,  4),
  groq:    new Limiter(28,  4),
  jina:    new Limiter(400, 14),   // free key is 500 rpm; fetching is not the bottleneck
  jinaAnon:new Limiter(18,  4),
  search:  new Limiter(55,  6)
};

/* ══════════════════════════ model adapters ══════════════════════════ */

async function callModel(which, prompt, { json = true } = {}) {
  const spec = CFG[which] || CFG.extractModel;
  const p = spec.provider;
  if (p === "gemini") {
    if (!CFG.geminiKey) throw new Error("No Gemini key set — open Settings.");
    return LIM.gemini.run(async () => {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${spec.model}:generateContent?key=${CFG.geminiKey}`,
        { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: json
              ? { responseMimeType: "application/json", temperature: 0.4 }
              : { temperature: 0.6, maxOutputTokens: 16000 }
          }) });
      if (!r.ok) throw new Error("gemini " + r.status + " " + (await r.text()).slice(0, 200));
      const j = await r.json();
      return (j.candidates?.[0]?.content?.parts || []).map((x) => x.text || "").join("");
    });
  }
  const openai = {
    mistral: { url: "https://api.mistral.ai/v1/chat/completions", key: CFG.mistralKey, lim: LIM.mistral },
    groq:    { url: "https://api.groq.com/openai/v1/chat/completions", key: CFG.groqKey, lim: LIM.groq }
  }[p];
  if (!openai) throw new Error("Unknown provider " + p);
  if (!openai.key) throw new Error(`No ${p} key set — open Settings.`);
  return openai.lim.run(async () => {
    const r = await fetch(openai.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + openai.key },
      body: JSON.stringify({
        model: spec.model, temperature: json ? 0.4 : 0.6,
        ...(json ? { response_format: { type: "json_object" } } : {}),
        messages: [{ role: "user", content: prompt }]
      }) });
    if (!r.ok) throw new Error(p + " " + r.status + " " + (await r.text()).slice(0, 200));
    const j = await r.json();
    return j.choices?.[0]?.message?.content || "";
  });
}

function parseJson(txt) {
  try { return JSON.parse(txt); } catch {}
  const m = String(txt).match(/[\{\[][\s\S]*[\}\]]/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  throw new Error("Model returned no parseable JSON");
}
const askJson = async (which, prompt) => parseJson(await callModel(which, prompt, { json: true }));

/* ══════════════════════════ model discovery ══════════════════════════
   Model names change under you and a wrong one fails instantly. Never guess:
   ask the provider what this key can actually reach, and remember the answer. */

async function listModels(prov) {
  if (prov === "gemini") {
    if (!CFG.geminiKey) throw new Error("No Gemini key saved.");
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=" + CFG.geminiKey);
    if (!r.ok) throw new Error("Gemini " + r.status + " — " + (await r.text()).slice(0, 160));
    return ((await r.json()).models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m) => String(m.name).replace(/^models\//, ""))
      .filter((n) => !/embedding|aqa|imagen|veo|tts|vision|thinking/i.test(n));
  }
  if (prov === "groq") {
    if (!CFG.groqKey) throw new Error("No Groq key saved.");
    const r = await fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: "Bearer " + CFG.groqKey } });
    if (!r.ok) throw new Error("Groq " + r.status + " — " + (await r.text()).slice(0, 160));
    return ((await r.json()).data || []).map((m) => m.id).filter((n) => !/whisper|guard|tts/i.test(n));
  }
  if (prov === "mistral") {
    if (!CFG.mistralKey) throw new Error("No Mistral key saved.");
    const r = await fetch("https://api.mistral.ai/v1/models", { headers: { Authorization: "Bearer " + CFG.mistralKey } });
    if (!r.ok) throw new Error("Mistral " + r.status + " — " + (await r.text()).slice(0, 160));
    return ((await r.json()).data || []).map((m) => m.id).filter((n) => !/embed|ocr|moderation/i.test(n));
  }
  throw new Error("Unknown provider " + prov);
}

// Cheapest-first: flash/mini/small before pro/large.
const rankModel = (n) =>
  (/flash-lite|mini|small/i.test(n) ? 0 : /flash/i.test(n) ? 1 : /pro|large/i.test(n) ? 3 : 2);
const sortModels = (list) => [...list].sort((a, b) => rankModel(a) - rankModel(b) || a.localeCompare(b));

/* Called before every run. If the configured model has not been confirmed
   reachable by this key, confirm it now and pick a working one if it is not.
   This is what makes the Check button optional rather than mandatory.        */
async function ensureModel() {
  const prov = CFG.planModel?.provider || "gemini";
  const want = CFG.planModel?.model || "";
  if (CFG.modelVerified === prov + "/" + want && want) return { ok: true, model: want, provider: prov };
  const list = sortModels(await listModels(prov));           // throws with a readable message
  if (!list.length) throw new Error(`That ${prov} key reaches no usable models.`);
  const model = list.includes(want) ? want : list[0];
  for (const slot of ["planModel", "extractModel", "writeModel"]) CFG[slot] = { provider: prov, model };
  CFG.modelList = list;
  CFG.modelVerified = prov + "/" + model;
  saveCfg();
  return { ok: true, model, provider: prov, autoPicked: model !== want };
}

/* ══════════════════════════ search adapters ══════════════════════════ */

async function searchWeb(query, n = 6) {
  const attempts = [];
  if (CFG.tavilyKey) attempts.push(async () => {
    const r = await fetch("https://api.tavily.com/search", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + CFG.tavilyKey },
      body: JSON.stringify({ query, max_results: n, search_depth: "basic" }) });
    if (!r.ok) throw new Error("tavily " + r.status);
    return ((await r.json()).results || []).map((x) => ({ url: x.url, title: x.title, snippet: x.content || "" }));
  });
  if (CFG.linkupKey) attempts.push(async () => {
    const r = await fetch("https://api.linkup.so/v1/search", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + CFG.linkupKey },
      body: JSON.stringify({ q: query, depth: "standard", outputType: "searchResults" }) });
    if (!r.ok) throw new Error("linkup " + r.status);
    return ((await r.json()).results || []).slice(0, n)
      .map((x) => ({ url: x.url, title: x.name || x.title, snippet: x.content || "" }));
  });
  if (CFG.serperKey) attempts.push(async () => {
    const r = await fetch("https://google.serper.dev/search", {
      method: "POST", headers: { "Content-Type": "application/json", "X-API-KEY": CFG.serperKey },
      body: JSON.stringify({ q: query, num: n }) });
    if (!r.ok) throw new Error("serper " + r.status);
    return ((await r.json()).organic || []).map((x) => ({ url: x.link, title: x.title, snippet: x.snippet || "" }));
  });
  if (CFG.jinaKey) attempts.push(async () => {           // last resort: Jina's own search
    const r = await fetch("https://s.jina.ai/?q=" + encodeURIComponent(query),
      { headers: { Authorization: "Bearer " + CFG.jinaKey, Accept: "application/json" } });
    if (!r.ok) throw new Error("jina-search " + r.status);
    return ((await r.json()).data || []).slice(0, n)
      .map((x) => ({ url: x.url, title: x.title, snippet: String(x.content || "").slice(0, 400) }));
  });
  if (!attempts.length) throw new Error("No search key set. Tavily's free tier needs no card.");
  LAST_SEARCH_ERR.length = 0;
  for (const a of attempts) {
    try { const out = await LIM.search.run(a); if (out.length) return out; LAST_SEARCH_ERR.push("empty result set"); }
    catch (e) { LAST_SEARCH_ERR.push(String(e.message).slice(0, 120)); }   // kept so /api/diag can say why
  }
  return [];
}
const LAST_SEARCH_ERR = [];

/* ══════════════════════════ page fetch + cache ══════════════════════════ */

const JUNK = /(^|\.)(pinterest|quora|facebook|instagram|tiktok)\.com$/i;
function quality(url, title = "") {
  let s = 50;
  try {
    const h = new URL(url).hostname.replace(/^www\./, "");
    if (JUNK.test(h)) s -= 35;
    if (/\.(gov|edu)(\.|$)/.test(h)) s += 25;
    if (/(docs|documentation|developer|api)\./.test(h)) s += 20;
    if (/github\.com|arxiv\.org|nih\.gov|who\.int/.test(h)) s += 18;
    if (/(medium|substack|dev\.to|hashnode)\./.test(h)) s -= 6;
    if (/\b(best|top)\s*\d+\b/i.test(title)) s -= 18;         // listicle tell
    if (/\d{4}/.test(title)) s += 4;
  } catch { s -= 20; }
  return Math.max(0, Math.min(100, s));
}

async function fetchPage(url) {
  const cached = docByUrl(url);
  if (cached && cached.status === "ok") {
    const p = path.join(PAGES, cached.raw);
    if (fs.existsSync(p)) return { doc: cached, text: fs.readFileSync(p, "utf8"), cacheHit: true };
  }
  const lim = CFG.jinaKey ? LIM.jina : LIM.jinaAnon;
  const headers = CFG.jinaKey ? { Authorization: "Bearer " + CFG.jinaKey } : undefined;
  let text = "", status = "ok";
  try {
    const r = await lim.run(() => fetch("https://r.jina.ai/" + url, { headers }));
    if (!r.ok) throw new Error(String(r.status));
    text = await r.text();
    if (text.length < 180) status = "thin";
  } catch (e) { status = "failed:" + String(e.message).slice(0, 40); }

  const raw = hash(url) + ".md";
  if (status === "ok" || status === "thin") { try { fs.writeFileSync(path.join(PAGES, raw), text); } catch {} }
  let doc = cached;
  if (!doc) { doc = { id: uid("d_"), url }; DB.documents.push(doc); }
  Object.assign(doc, {
    title: (text.match(/^Title:\s*(.+)$/m) || [])[1] || doc.title || url,
    domain: (() => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return "?"; } })(),
    fetchedAt: Date.now(), status, raw, chars: text.length,
    quality: quality(url, doc.title || "")
  });
  save();
  return { doc, text, cacheHit: false };
}
const readDoc = (doc) => {
  try { return fs.readFileSync(path.join(PAGES, doc.raw), "utf8"); } catch { return ""; }
};

/* ══════════════════════════ prompts ══════════════════════════ */

const MISSIONS = {
  market: {
    label: "Market",
    plan: "competitors, the subject's own separate product lines, suppliers, named customer organisations, pricing, enabling technology, and named people",
    find: "structural facts about this subject specifically — mispriced assets, unpriced dependencies, contradictions between its own business lines"
  },
  opportunity: {
    label: "Opportunity",
    plan: "who already sells this, who buys it, what they pay, which budgets fund it, what is currently failing, named institutions and named vendors, procurement patterns and dated signals",
    find: "a specific opening: who needs what, evidence they need it, and the dated trigger making it now"
  },
  repo: {
    label: "Repo",
    plan: "the components, dependencies, invariants and trust boundaries in the code, plus known CVEs and issues in the libraries it uses",
    find: "a concrete weakness: what breaks, the precise conditions, and the smallest fix"
  },
  research: {
    label: "Research",
    plan: "the entities, mechanisms, named studies and datasets bearing on the question, including at least one line of evidence that contradicts the obvious answer",
    find: "a tension between findings both treated as true, or a mechanism explaining a named anomaly"
  },
  premortem: {
    label: "Pre-mortem",
    plan: "the assumptions the plan rests on, named dependencies outside its control, named stakeholders who can block it, comparable efforts that failed and why",
    find: "a specific way this dies, the earliest observable signal, and what must be true for it to survive"
  }
};

function planPrompt(run) {
  const m = MISSIONS[run.mission] || MISSIONS.market;
  return `You are planning a web research run. Output questions, not topics.

SUBJECT: ${run.subject}
ANGLE: chase ${m.plan}
${run.notes ? "USER NOTES: " + run.notes : ""}
${run.repoContext ? "REPOSITORY CONTEXT:\n" + run.repoContext.slice(0, 6000) : ""}

Write ${run.mode === "flash" ? 5 : 14} research QUESTIONS. Each must be answerable by finding a real page on the web, and specific enough that you could tell whether it had been answered.
Bad: "What is the market like?"  Good: "Which named institutions in the US have publicly deployed a classroom management platform since 2024, and what did they pay?"

For each question give 2-3 web search queries that would actually surface such a page. Queries should read like something a person types into Google — include product names, years, filetype hints, or site hints where useful.
${CFG.bangladeshLeg ? 'At least three questions must target Bangladesh specifically, with queries naming Bangladeshi institutions, ".bd" sites, or local vendors.' : ""}

JSON only:
{"questions":[{"text":"...","queries":["...","..."]}]}`;
}

function extractPrompt(batch, run) {
  return `Extract checkable claims from these pages for a research run.

SUBJECT: ${run.subject}
QUESTIONS BEING INVESTIGATED:
${run.questions.map((q, i) => `[q${i}] ${q.text}`).join("\n")}

RULES — these are enforced by the database, not by you:
1. Every claim MUST carry "quote": a VERBATIM span copied character-for-character from the page it came from. Do not paraphrase, do not tidy, do not fix typos. The quote is checked against the source text and the claim is DISCARDED if it is not found.
2. Quote 8-40 words. Enough to stand alone, not a whole paragraph.
3. Only claims that bear on one of the questions above. Set "q" to its index, or -1 if it is important but fits none.
4. Skip navigation, boilerplate, cookie notices and author bios.
5. A page with nothing relevant should return an empty claims array. That is a correct answer.

PAGES:
${batch.map((b) => `=== DOC ${b.doc.id} — ${b.doc.title} (${b.doc.domain}) ===\n${b.text.slice(0, 9000)}`).join("\n\n")}

JSON only:
{"claims":[{"doc":"d_xxx","q":0,"text":"the claim in one sentence","quote":"verbatim span from the page","confidence":70}]}`;
}

function crossPrompt(question, claims) {
  return `Cross-examine evidence gathered for one research question.

QUESTION: ${question.text}

CLAIMS (id · source domain · claim):
${claims.map((c) => `${c.id} · ${c.domain} · ${c.text}`).join("\n")}

Find:
- pairs that CONTRADICT each other (genuine disagreement about a fact, not different wording)
- pairs that are DUPLICATES (same fact, different source — this is corroboration, note it)
- whether the question is answered, contested, or still open

JSON only:
{"status":"answered|contested|open","summary":"one sentence on the state of evidence","links":[{"a":"c_x","b":"c_y","kind":"contradicts|duplicates","note":"what differs"}]}`;
}

function writePrompt(run, claims, angle) {
  const byQ = run.questions.map((q, i) => {
    const cs = claims.filter((c) => c.q === i);
    if (!cs.length) return `## [q${i}] ${q.text}\n(no evidence found)`;
    return `## [q${i}] ${q.text}  — status: ${q.status || "open"}\n` +
      cs.map((c) => `- [${c.id}] (${c.domain}) ${c.text}\n  > "${c.quote}"`).join("\n");
  }).join("\n\n");
  const orphans = claims.filter((c) => c.q === -1).slice(0, 25);

  return `Write a research report from gathered evidence. You are writing for one informed reader who will check your work.

SUBJECT: ${run.subject}
${angle ? "ANGLE THE READER ASKED FOR: " + angle : ""}
LENGTH: ${run.mode === "flash" ? "600-900 words" : "1800-3500 words"}

EVIDENCE, grouped by the question it answers:
${byQ}
${orphans.length ? "\n## Unfiled but notable\n" + orphans.map((c) => `- [${c.id}] (${c.domain}) ${c.text}`).join("\n") : ""}

HOW TO WRITE IT:
- Markdown. Open with a section "## What this comes down to" of 3-5 bullets, each a finding, not a summary of the topic.
- Then a section per question, using the question as a heading rewritten as a statement.
- CITE EVERY FACTUAL SENTENCE with the claim id in square brackets, like [c_a1b2]. Multiple ids are fine. A sentence with no citation must be your own reasoning, and must be marked: begin it with "Unsourced:" so the reader can see the join.
- Where sources contradict, say so plainly and give both, with both ids. Never average disagreement into a confident sentence.
- End with "## What would change this" — the 3 cheapest checks that would overturn the main findings.
- No preamble, no "in conclusion", no restating the brief. Start at the first heading.`;
}

/* ══════════════════════════ the pipeline ══════════════════════════ */

const BUS = new Map();                                   // runId → Set<res>
function emit(runId, type, data) {
  const run = DB.runs.find((r) => r.id === runId);
  if (run) { run.log ||= []; run.log.push({ t: Date.now(), type, ...data });
             if (run.log.length > 4000) run.log.splice(0, 1500); save(); }
  const subs = BUS.get(runId); if (!subs) return;
  const line = `data: ${JSON.stringify({ type, ...data })}\n\n`;
  for (const res of subs) { try { res.write(line); } catch {} }
}

async function pool(items, n, worker) {
  const it = items[Symbol.iterator]();
  const runners = Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) { const { value, done } = it.next(); if (done) return;
      try { await worker(value); } catch (e) { /* one failure never stops the swarm */ } }
  });
  await Promise.all(runners);
}

const norm = (s) => String(s).toLowerCase().replace(/[\s ]+/g, " ").replace(/[“”„]/g, '"').replace(/[’‘]/g, "'").trim();

async function runPipeline(run) {
  const t0 = Date.now();
  const flash = run.mode === "flash";
  try {
    /* ---- 1 · PLAN ---- */
    run.stage = "plan"; emit(run.id, "stage", { stage: "plan" });
    const plan = await askJson("planModel", planPrompt(run));
    run.questions = (plan.questions || []).slice(0, flash ? 6 : 16)
      .map((q) => ({ text: String(q.text), queries: (q.queries || []).slice(0, flash ? 2 : 3), status: "open" }));
    if (!run.questions.length) throw new Error("Planner returned no questions");
    save(); emit(run.id, "plan", { questions: run.questions.map((q) => q.text) });
    if (run.stop) return finish(run, t0);

    /* ---- 2 · SEARCH ---- */
    run.stage = "search"; emit(run.id, "stage", { stage: "search" });
    const found = new Map();
    const jobs = [];
    run.questions.forEach((q, qi) => q.queries.forEach((text) => jobs.push({ text, qi })));
    await pool(jobs, 5, async (j) => {
      if (run.stop) return;
      const hits = await searchWeb(j.text, flash ? 4 : 6);
      run.searchCredits = (run.searchCredits || 0) + 1;
      for (const h of hits) if (h.url && !found.has(h.url)) found.set(h.url, { ...h, qi: j.qi });
      emit(run.id, "search", { q: j.text, n: hits.length, total: found.size });
    });
    let targets = [...found.values()]
      .map((u) => ({ ...u, score: quality(u.url, u.title) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, flash ? 14 : 240);
    if (run.stop) return finish(run, t0);

    /* ---- 3 · FETCH ---- */
    run.stage = "fetch"; emit(run.id, "stage", { stage: "fetch", planned: targets.length });
    const fetched = [];
    let done = 0;
    await pool(targets, CFG.jinaKey ? 12 : 4, async (t) => {
      if (run.stop) return;
      const { doc, text, cacheHit } = await fetchPage(t.url);
      doc.runs = [...new Set([...(doc.runs || []), run.id])];
      done++;
      emit(run.id, "fetch", { url: t.url, domain: doc.domain, status: doc.status,
                              chars: doc.chars, cacheHit, done, of: targets.length });
      if (doc.status === "ok" || doc.status === "thin") fetched.push({ doc, text, qi: t.qi });
    });
    /* If page reading is blocked entirely — a firewall, a dead r.jina.ai — the run
       used to end here with nothing. Fall back to the search snippets instead:
       weaker evidence, but the quote rule still applies to them, and a degraded
       report beats a silent empty one. Marked so the report can say what it is. */
    if (!fetched.length && targets.some((t) => (t.snippet || "").length > 80)) {
      run.snippetFallback = true;
      emit(run.id, "note", { message: "Page reading failed for every URL — falling back to search snippets. Run Test connection in Settings." });
      for (const t of targets) {
        const s = String(t.snippet || "");
        if (s.length < 80) continue;
        let doc = docByUrl(t.url);
        if (!doc) { doc = { id: uid("d_"), url: t.url }; DB.documents.push(doc); }
        Object.assign(doc, {
          title: t.title || t.url,
          domain: (() => { try { return new URL(t.url).hostname.replace(/^www\./, ""); } catch { return "?"; } })(),
          status: "snippet", chars: s.length, score: quality(t.url, t.title),
          runs: [...new Set([...(doc.runs || []), run.id])]
        });
        fetched.push({ doc, text: s, qi: t.qi });
      }
    }
    run.docCount = fetched.length; save();
    if (run.stop) return finish(run, t0);
    if (!fetched.length) {                    // never end silently — say which leg died
      run.error = targets.length
        ? `Found ${targets.length} sources but could not read any of them. Page reading is blocked — open Settings and press Test connection.`
        : "Search returned no results at all. Check the search key under Settings → Test connection.";
      emit(run.id, "error", { message: run.error });
      return finish(run, t0);
    }

    /* ---- 4 · EXTRACT (batched; quotes verified against source) ---- */
    run.stage = "extract"; emit(run.id, "stage", { stage: "extract", docs: fetched.length });
    const batches = [];
    const per = flash ? 6 : 8;
    for (let i = 0; i < fetched.length; i += per) batches.push(fetched.slice(i, i + per));
    let kept = 0, dropped = 0;
    await pool(batches, 2, async (b) => {
      if (run.stop) return;
      const out = await askJson("extractModel", extractPrompt(b, run));
      const texts = new Map(b.map((x) => [x.doc.id, norm(x.text)]));
      for (const c of out.claims || []) {
        const src = texts.get(c.doc);
        const quote = String(c.quote || "");
        // the constraint: the quote must actually appear in the page we fetched
        if (!src || quote.split(/\s+/).length < 4 || !src.includes(norm(quote))) { dropped++; continue; }
        const doc = b.find((x) => x.doc.id === c.doc).doc;
        DB.claims.push({ id: uid("c_"), runId: run.id, docId: c.doc, domain: doc.domain, url: doc.url,
                         q: Number.isInteger(c.q) ? c.q : -1, text: String(c.text).slice(0, 400),
                         quote: quote.slice(0, 600), confidence: Math.max(0, Math.min(100, Number(c.confidence) || 60)) });
        kept++;
      }
      run.kept = kept; run.dropped = dropped; save();
      emit(run.id, "extract", { kept, dropped, batches: batches.length });
    });
    if (run.stop) return finish(run, t0);

    /* ---- 5 · CROSS-EXAMINE ---- */
    if (!flash) {
      run.stage = "cross"; emit(run.id, "stage", { stage: "cross" });
      await pool(run.questions.map((q, i) => ({ q, i })), 2, async ({ q, i }) => {
        if (run.stop) return;
        const cs = DB.claims.filter((c) => c.runId === run.id && c.q === i);
        if (cs.length < 2) { q.status = cs.length ? "answered" : "open"; return; }
        const out = await askJson("extractModel", crossPrompt(q, cs));
        q.status = ["answered", "contested", "open"].includes(out.status) ? out.status : "answered";
        q.summary = String(out.summary || "").slice(0, 300);
        for (const l of out.links || []) {
          if (!l.a || !l.b) continue;
          DB.links.push({ runId: run.id, a: l.a, b: l.b, kind: l.kind === "contradicts" ? "contradicts" : "duplicates",
                          note: String(l.note || "").slice(0, 240) });
        }
        save(); emit(run.id, "cross", { q: q.text, status: q.status });
      });
    }
    if (run.stop) return finish(run, t0);

    /* ---- 6 · WRITE ---- */
    await writeReport(run, null);
    return finish(run, t0);
  } catch (e) {
    run.error = String(e.message || e);
    emit(run.id, "error", { message: run.error });
    return finish(run, t0);
  }
}

async function writeReport(run, angle) {
  run.stage = "write"; emit(run.id, "stage", { stage: "write" });
  const claims = DB.claims.filter((c) => c.runId === run.id);
  if (!claims.length) { emit(run.id, "error", { message: "No verified claims to write from." }); return null; }
  const md = await callModel("writeModel", writePrompt(run, claims, angle), { json: false });
  const rep = { id: uid("r_"), runId: run.id, created: Date.now(), angle: angle || "", md };
  DB.reports.push(rep); run.reportId = rep.id; save();
  emit(run.id, "report", { id: rep.id });
  return rep;
}

function finish(run, t0) {
  run.stage = run.error ? "error" : run.stop ? "stopped" : "done";
  run.finished = Date.now(); run.ms = Date.now() - t0; save();
  emit(run.id, "done", { stage: run.stage, ms: run.ms, kept: run.kept || 0, dropped: run.dropped || 0 });
}

/* ══════════════════════════ repo ingest (side use) ══════════════════════════ */

async function repoContext(url) {
  const m = String(url).match(/github\.com\/([\w.-]+)\/([\w.-]+)/);
  if (!m) return null;
  const repo = `${m[1]}/${m[2]}`.replace(/\.git$/, "");
  const meta = await (await fetch(`https://api.github.com/repos/${repo}`)).json();
  if (meta.message) throw new Error("GitHub: " + meta.message);
  const tree = await (await fetch(`https://api.github.com/repos/${repo}/git/trees/${meta.default_branch}?recursive=1`)).json();
  const files = (tree.tree || []).filter((f) => f.type === "blob");
  const want = files.filter((f) => {
    const b = f.path.split("/").pop();
    return /^(readme|go\.mod|package\.json|Cargo\.toml|requirements\.txt|Dockerfile|docker-compose)/i.test(b)
      || /\.(go|rs|ts|js|py)$/.test(f.path);
  }).sort((a, b) => a.path.split("/").length - b.path.split("/").length).slice(0, 14);
  let out = `REPO ${repo} — ${meta.description || ""}\nLanguage: ${meta.language}\nFiles:\n` +
            files.map((f) => f.path).slice(0, 300).join("\n") + "\n";
  for (const f of want) {
    try {
      const r = await fetch(`https://raw.githubusercontent.com/${repo}/${meta.default_branch}/${f.path}`);
      if (r.ok) out += `\n=== ${f.path} ===\n${(await r.text()).slice(0, 6000)}\n`;
    } catch {}
  }
  return { repo, text: out };
}

/* ══════════════════════════ http ══════════════════════════ */

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };
const json = (res, obj, code = 200) => {
  res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj));
};
const body = (req) => new Promise((r) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { try { r(JSON.parse(b || "{}")); } catch { r({}); } }); });

/* If this is reachable from the internet, it must not be an open faucet on your
   free-tier quota. Set SPIDER_PASSWORD and every request needs it. Unset —
   the local case — nothing changes.                                          */
const PASSWORD = process.env.SPIDER_PASSWORD || "";
function authed(req) {
  if (!PASSWORD) return true;
  const h = req.headers.authorization || "";
  if (!h.startsWith("Basic ")) return false;
  const pass = Buffer.from(h.slice(6), "base64").toString().split(":").slice(1).join(":");
  // constant-time-ish: compare fixed-length digests, not the raw strings
  return crypto.timingSafeEqual(crypto.createHash("sha256").update(pass).digest(),
                                crypto.createHash("sha256").update(PASSWORD).digest());
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  const p = u.pathname;
  if (!authed(req)) {
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Spider-Bot"' });
    return res.end("Password required.");
  }
  try {
    /* ---- API ---- */
    if (p === "/api/state") {
      return json(res, {
        keys: Object.fromEntries(["jinaKey","tavilyKey","linkupKey","serperKey","geminiKey","mistralKey","groqKey"]
          .map((k) => [k, !!CFG[k]])),
        models: { planModel: CFG.planModel, extractModel: CFG.extractModel, writeModel: CFG.writeModel },
        modelList: CFG.modelList || [],
        modelVerified: !!CFG.modelVerified,
        bangladeshLeg: !!CFG.bangladeshLeg,
        runs: DB.runs.slice(-40).reverse().map((r) => ({
          id: r.id, subject: r.subject, mission: r.mission, mode: r.mode, stage: r.stage,
          started: r.started, ms: r.ms, docCount: r.docCount || 0, kept: r.kept || 0, dropped: r.dropped || 0 })),
        corpus: { documents: DB.documents.length, claims: DB.claims.length }
      });
    }
    if (p === "/api/models") {
      const prov = u.searchParams.get("provider") || "gemini";
      try {
        const models = sortModels(await listModels(prov));
        if (models.length) {                    // remember, so the dropdown survives a reload
          CFG.modelList = models;
          if (!models.includes(CFG.planModel?.model) || CFG.planModel?.provider !== prov) {
            for (const slot of ["planModel", "extractModel", "writeModel"]) CFG[slot] = { provider: prov, model: models[0] };
          }
          CFG.modelVerified = prov + "/" + CFG.planModel.model;
          saveCfg();
        }
        return json(res, { models, selected: CFG.planModel?.model || "" });
      } catch (e) { return json(res, { error: String(e.message).slice(0, 200) }); }
    }
    /* One button that tells you which of the three legs is broken. Everything
       that can fail at run time fails here first, cheaply, with the real error. */
    if (p === "/api/diag") {
      const out = { model: null, search: null, fetch: null };
      try {
        const m = await ensureModel();
        const txt = await callModel("planModel", 'Reply with exactly: {"ok":true}', { json: true });
        out.model = { ok: /ok/i.test(txt), detail: `${m.provider} · ${m.model}` };
      } catch (e) { out.model = { ok: false, detail: String(e.message).slice(0, 200) }; }
      try {
        const r = await searchWeb("open source classroom management system", 3);
        out.search = { ok: r.length > 0,
                       detail: r.length ? `${r.length} results, first: ${r[0].url}` : "every provider failed — " + (LAST_SEARCH_ERR.join("; ") || "no reason given") };
      } catch (e) { out.search = { ok: false, detail: String(e.message).slice(0, 200) }; }
      try {
        // Direct, so a diagnostic never writes junk into the corpus.
        const r = await fetch("https://r.jina.ai/https://example.com",
          { headers: CFG.jinaKey ? { Authorization: "Bearer " + CFG.jinaKey } : undefined });
        const t = r.ok ? await r.text() : "";
        out.fetch = { ok: r.ok && t.length > 50,
                      detail: r.ok ? `${t.length} chars · ${CFG.jinaKey ? "keyed, 500 pages/min" : "anonymous, 20 pages/min"}`
                                   : `r.jina.ai returned ${r.status}` };
      } catch (e) { out.fetch = { ok: false, detail: "cannot reach r.jina.ai — " + String(e.message).slice(0, 160) }; }
      return json(res, out);
    }
    if (p === "/api/config" && req.method === "POST") {
      const b = await body(req);
      const keyChanged = ["geminiKey", "groqKey", "mistralKey"].some((k) => k in b && b[k] !== CFG[k]);
      for (const k of Object.keys(DEFAULT_CFG)) if (k in b && k !== "_comment") CFG[k] = b[k];
      if (b.provider && b.model) {
        for (const slot of ["planModel", "extractModel", "writeModel"]) CFG[slot] = { provider: b.provider, model: b.model };
        CFG.modelVerified = b.provider + "/" + b.model;
      }
      // A new key may reach a different set of models, so force a re-check.
      if (keyChanged) { CFG.modelVerified = ""; CFG.modelList = []; }
      saveCfg(); return json(res, { ok: true });
    }
    if (p === "/api/run" && req.method === "POST") {
      const b = await body(req);
      const run = { id: uid("run_"), subject: String(b.subject || "").slice(0, 300),
                    mission: MISSIONS[b.mission] ? b.mission : "market",
                    mode: b.mode === "deep" ? "deep" : "flash",
                    notes: String(b.notes || "").slice(0, 2000),
                    started: Date.now(), stage: "queued", questions: [], log: [] };
      if (!run.subject) return json(res, { error: "No subject" }, 400);
      // Refuse a run that cannot possibly work, and say exactly why.
      const prov = CFG.planModel?.provider || "gemini";
      const provKey = { gemini: CFG.geminiKey, mistral: CFG.mistralKey, groq: CFG.groqKey }[prov];
      if (!provKey) return json(res, { error: `No ${prov} key set. Open Settings and add one.` }, 400);
      if (!CFG.tavilyKey && !CFG.linkupKey && !CFG.serperKey && !CFG.jinaKey)
        return json(res, { error: "No search key set. Tavily's free tier needs no card." }, 400);
      // Confirm the model name against the provider before spending a run on it.
      // If it was never checked, or is no longer served, pick a working one now.
      try { await ensureModel(); }
      catch (e) { return json(res, { error: "Model check failed — " + String(e.message).slice(0, 200) }, 400); }
      DB.runs.push(run); save();
      (async () => {
        if (/github\.com/.test(run.subject)) {
          try { const rc = await repoContext(run.subject);
                if (rc) { run.repoContext = rc.text; run.subject = rc.repo; run.mission = "repo"; save(); } } catch {}
        }
        runPipeline(run);
      })();
      return json(res, { id: run.id });
    }
    if (p.startsWith("/api/stream/")) {
      const id = p.split("/").pop();
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(": open\n\n");
      // Replay. A fast run can finish before the browser subscribes; without
      // this the UI waits forever for events that already fired.
      const past = DB.runs.find((r) => r.id === id);
      for (const e of past?.log || []) { try { res.write(`data: ${JSON.stringify(e)}\n\n`); } catch {} }
      if (past && ["done", "error", "stopped"].includes(past.stage)) {
        try { res.write(`data: ${JSON.stringify({ type: "done", stage: past.stage, ms: past.ms || 0,
          kept: past.kept || 0, dropped: past.dropped || 0 })}\n\n`); } catch {}
      }
      if (!BUS.has(id)) BUS.set(id, new Set());
      BUS.get(id).add(res);
      const ka = setInterval(() => { try { res.write(": ka\n\n"); } catch {} }, 20000);
      req.on("close", () => { clearInterval(ka); BUS.get(id)?.delete(res); });
      return;
    }
    if (p.startsWith("/api/run/")) {
      const [, , , id, action] = p.split("/");
      const run = DB.runs.find((r) => r.id === id);
      if (!run) return json(res, { error: "no such run" }, 404);
      if (action === "stop") { run.stop = true; save(); return json(res, { ok: true }); }
      if (action === "steer" && req.method === "POST") {
        const b = await body(req);
        if (b.question) { run.questions.push({ text: String(b.question), queries: [String(b.question)], status: "open", added: true }); save(); }
        return json(res, { ok: true });
      }
      if (action === "report" && req.method === "POST") {
        const b = await body(req);
        const rep = await writeReport(run, String(b.angle || "").slice(0, 300));
        return json(res, { id: rep?.id, md: rep?.md });
      }
      const claims = DB.claims.filter((c) => c.runId === id);
      const ids = new Set(claims.map((c) => c.id));
      return json(res, {
        run: { ...run, log: (run.log || []).slice(-400) },
        questions: run.questions,
        claims,
        links: DB.links.filter((l) => l.runId === id && ids.has(l.a) && ids.has(l.b)),
        documents: DB.documents.filter((d) => (d.runs || []).includes(id)),
        report: DB.reports.filter((r) => r.runId === id).slice(-1)[0] || null
      });
    }
    if (p === "/api/doc") {
      const d = DB.documents.find((x) => x.id === u.searchParams.get("id"));
      if (!d) return json(res, { error: "no doc" }, 404);
      return json(res, { doc: d, text: readDoc(d).slice(0, 200000) });
    }
    if (p === "/api/corpus") {
      const q = (u.searchParams.get("q") || "").toLowerCase();
      let docs = DB.documents;
      if (q) docs = docs.filter((d) => (d.title + " " + d.url).toLowerCase().includes(q) || readDoc(d).toLowerCase().includes(q));
      return json(res, { total: DB.documents.length, matched: docs.length,
        documents: docs.slice(-400).reverse().map((d) => ({ ...d, claims: DB.claims.filter((c) => c.docId === d.id).length })) });
    }

    /* ---- static ---- */
    let file = p === "/" ? "/index.html" : p;
    const full = path.join(DIR, "public", path.normalize(file).replace(/^(\.\.[/\\])+/, ""));
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "text/plain" });
      return fs.createReadStream(full).pipe(res);
    }
    res.writeHead(404); res.end("not found");
  } catch (e) {
    json(res, { error: String(e.message || e) }, 500);
  }
});

server.listen(PORT, () => {
  const have = ["geminiKey","mistralKey","groqKey"].filter((k) => CFG[k]).length;
  console.log(`\n  Spider-Bot Mark Two  →  http://localhost:${PORT}\n`);
  console.log(`  corpus     ${DB.documents.length} pages · ${DB.claims.length} claims`);
  console.log(`  model keys ${have ? "set" : "MISSING — open Settings in the UI"}`);
  console.log(`  search     ${CFG.tavilyKey || CFG.linkupKey || CFG.serperKey || CFG.jinaKey ? "set" : "MISSING — Tavily's free tier needs no card"}`);
  console.log(`  page read  Jina${CFG.jinaKey ? " (keyed, 500 rpm)" : " (anonymous, 20 rpm — a free key makes this 25x faster)"}\n`);
});
