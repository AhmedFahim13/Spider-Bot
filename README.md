# Spider-Bot Mark Two

A local research backend that fans out across the web, keeps every page it reads on disk,
and writes a sourced report over the pile.

**The rule the whole thing is built on:** a claim whose verbatim quote cannot be found in the
page it supposedly came from is never stored. Quotes are checked against the fetched text —
not trusted. The run tells you how many claims it threw away for failing that check.

---

## Run it

```bash
node server.js
```

Then open <http://localhost:7777>. Node 18 or newer. **No `npm install` — there are no dependencies.**

Deploying it somewhere? Read [DEPLOY.md](DEPLOY.md) — it needs a real process and a
writable disk, which rules serverless out, and it needs `SPIDER_PASSWORD` set before it
faces the internet.

---

## Keys

Open **Settings** in the UI. Everything is written to `config.json` next to the server and
never leaves your machine. You can also set them as environment variables
(`GEMINI_API_KEY`, `TAVILY_API_KEY`, `JINA_API_KEY`, …).

| Key | Free tier | Why it matters |
|---|---|---|
| **Gemini** — [aistudio.google.com/apikey](https://aistudio.google.com/apikey) | 10 req/min · 250K tokens/min · 1,500/day | The workhorse. Required. |
| **Tavily** — [tavily.com](https://tavily.com) | 1,000 searches/month, no card | Required for web search. |
| **Jina** — [jina.ai/reader](https://jina.ai/reader) | free key | Raises page reading from 20 to **500 pages/min**. Optional but transformative. |
| Linkup | 4,000 queries | Search overflow once Tavily runs dry. |
| Serper | 2,500 one-time | Reserve. |
| Mistral | 1 req/s · 500K tokens/min | Extraction overflow. |
| Groq | 30 req/min · **8K tokens/min** | Fast but the token ceiling is tiny — short calls only. |

**Page reading works with no key at all**, just 25× slower.

---

## Two modes

- **Flash** — 5 questions, ~10 searches, ~14 pages, no cross-examination. Under a minute.
- **Deep** — 14 questions, ~40 searches, up to 240 pages, cross-examined for contradictions.
  Ten to twenty minutes, nearly all of it waiting on Gemini's 10 requests/minute limit.

## The five views

- **Report** — every factual sentence carries a citation chip. Click one and the verbatim
  quote, the domain and a link to the source open inline. Sentences the model reasoned rather
  than read are prefixed `Unsourced:` and highlighted.
- **Corpus** — every page ever fetched, across every run. Sortable, and the search box runs
  over the **full text** of all cached pages, not just titles.
- **Contested** — where two sources disagree, both quotes side by side. Deep runs only.
- **Claims** — the raw extraction table: claim, quote, source, question.
- **Swarm** — the live fetch log. Cache hits are dimmed so you can see what's genuinely new.

The **question rail** on the left scales itself: nodes shrink and labels drop out as the
question count rises, so a 16-question run stays as legible as a 5-question one.

---

## Things worth knowing

**Rewriting is free.** The corpus lives in `data/`, so "Rewrite" regenerates the report at a
different angle or length using one model call and zero fetches. This is the thing a deep
research report structurally cannot do.

**The cache is global.** `documents.url` is unique across all runs, so researching a subject
twice only fetches what's new.

**Paste a GitHub URL** as the subject and it pulls the file tree plus the dozen files that
actually describe the architecture, then researches against that.

**Data lives in plain files.** `data/corpus.json` is the index, `data/pages/*.md` are the
cached pages. Delete either and it rebuilds. Nothing is locked in a binary format.

---

## If a run hangs

It can't any more — but here's what was wrong and what to do if something else goes quiet.

The pipeline starts the moment you press Run, but the browser only subscribes to the
progress stream *after* the server replies. A run that failed in 8ms — a missing key, a bad
model name — finished before anything was listening, so the page sat on "Working…" forever
while the error sat in the server log.

Three things now prevent that: the stream **replays** everything that already happened when
you connect, a **watchdog polls** the run every 3 seconds regardless of the stream, and a run
that cannot possibly work is **refused up front** with the reason.

**Model names are the other instant-failure cause**, and you no longer have to think about
them. Before every run the server asks the provider which models your key can actually reach
and picks a working one. The **Check** button is only there if you want a specific model
rather than the cheapest working one; the dropdown now remembers what was chosen.

## Test connection

Settings → **Test connection** runs all three legs for real and tells you which is broken:

```
✓  model         gemini · gemini-2.5-flash
✓  search        3 results, first: https://…
✗  page reading  r.jina.ai returned 403
```

Model and search must both pass for a run to work. Page reading failing only degrades the
run — if no page can be read, the pipeline now falls back to search snippets and says so in
the report, rather than finishing empty.

The equivalent from a terminal:

```bash
curl -s -o /dev/null -w "%{http_code} %{size_download} %{time_total}s\n" \
  https://r.jina.ai/https://example.com
```
