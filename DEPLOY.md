# Deploying Spider-Bot

The app is a single long-running Node process with no dependencies. It needs
two things a host must provide: **time** (a Deep run takes 10–30 minutes) and
**a writable disk** (the corpus and the page cache are files).

That rules out serverless. Vercel Functions cap at
[300 seconds on Hobby](https://vercel.com/docs/functions/limitations#max-duration)
and their filesystem is read-only apart from an ephemeral `/tmp`, so a Deep run
is killed two-thirds of the way through and the corpus never survives a second
request. Render, Railway and Fly all run the process as-is.

---

## Before anything: set a password

The app has no login. Deployed without `SPIDER_PASSWORD`, anyone who finds the
URL spends your Gemini and Tavily quota. Set it and every request needs it:

```
SPIDER_PASSWORD=<something long>
```

Your browser will ask once. Leave the username blank.

---

## Render

1. Push this repo to GitHub.
2. dashboard.render.com → **New** → **Blueprint** → pick the repo. It reads
   `render.yaml`.
3. It will prompt for the four secrets. Paste them.
4. Deploy.

**The free instance type has no persistent disk.** Disks are paid-only. On free,
delete the `disk:` block and the `DATA_DIR` variable from `render.yaml`: the app
runs fine, but the corpus resets whenever the instance sleeps (after ~15 minutes
idle) or redeploys — so the global cache and free rewrites only last a session.
The cheapest paid instance plus a 1 GB disk keeps it.

## Railway

1. railway.app → **New Project** → **Deploy from GitHub repo**.
2. Variables → add `GEMINI_API_KEY`, `TAVILY_API_KEY`, `JINA_API_KEY`,
   `SPIDER_PASSWORD`, and `DATA_DIR=/data`.
3. **Add a Volume** mounted at `/data`.
4. Deploy. Railway detects Node and runs `npm start`.

## Fly.io

`fly launch` then `fly volumes create corpus --size 1`, mount it at `/data`,
and set the same variables with `fly secrets set`.

---

## Environment variables

| Variable | Purpose |
|---|---|
| `GEMINI_API_KEY` | The workhorse model. Required. |
| `TAVILY_API_KEY` | Web search. Required. |
| `JINA_API_KEY` | Page reading at 500/min instead of 20. |
| `SPIDER_PASSWORD` | Required for any public deployment. |
| `DATA_DIR` | Where the corpus lives. Point at the mounted volume. |
| `PORT` | Set by the host automatically. |
| `LINKUP_API_KEY`, `SERPER_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY` | Optional overflow. |

Keys given as environment variables override `config.json`, so a deployed
instance never needs a config file — and on a read-only filesystem the server
warns once and carries on instead of crashing.

---

## A word on cost

Running it locally costs nothing and has no time limit. The only reason to
deploy is to reach it from a phone or another machine. If that is not something
you actually want, `node server.js` on your laptop is the better product.
