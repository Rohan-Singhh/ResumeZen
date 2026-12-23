<h1 align="center">ResumeZen</h1>
<p align="center">An AI resume review that reads your resume the way a recruiter will</p>

<p align="center">
  <a href="https://resume-zen.vercel.app">
    <img src="https://img.shields.io/badge/Open_the_live_app-%E2%86%92-1f2328?style=for-the-badge" alt="Open the live app" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/Rohan-Singhh/ResumeZen/actions/workflows/backend-tests.yml"><img src="https://github.com/Rohan-Singhh/ResumeZen/actions/workflows/backend-tests.yml/badge.svg" alt="Backend tests" /></a>
  <a href="https://sonarcloud.io/dashboard?id=Rohan-Singhh_ResumeZen"><img src="https://sonarcloud.io/api/project_badges/measure?project=Rohan-Singhh_ResumeZen&metric=alert_status" alt="Quality gate" /></a>
  <img src="https://img.shields.io/badge/node-22.x-3c873a" alt="Node 22" />
</p>

<p align="center">
  <img src="./docs/images/landing.jpg" alt="ResumeZen: an annotated sample resume next to its score breakdown" width="900" />
</p>

<p align="center">
  <a href="#how-an-analysis-works">How an analysis works</a> · <a href="#architecture">Architecture</a> · <a href="#design-decisions">Design decisions</a>
</p>

<p align="center">
  <a href="#api">API</a> · <a href="#running-locally">Run locally</a> · <a href="#testing">Testing</a> · <a href="#known-limitations">Known limitations</a>
</p>

## Features

<table>
<tr>
<td width="40%" valign="middle">
<h3>What a recruiter would flag</h3>
A screening verdict, a hiring-risk level, and the exact lines that would make someone stop reading.
</td>
<td width="60%">
<img src="./docs/images/feature-recruiter-flags.png" alt="Recruiter screen: likely to pass, with two flagged lines" width="100%" />
</td>
</tr>
<tr>
<td width="40%" valign="middle">
<h3>Claims without numbers</h3>
Every line that asserts impact but never proves it, with a rewrite that shows where the figures go.
</td>
<td width="60%">
<img src="./docs/images/feature-claims-without-numbers.png" alt="A vague bullet next to its suggested rewrite with placeholders for the numbers" width="100%" />
</td>
</tr>
<tr>
<td width="40%" valign="middle">
<h3>Missing keywords</h3>
Terms the roles you want ask for and your resume never mentions.
</td>
<td width="60%">
<img src="./docs/images/feature-missing-keywords.png" alt="Missing keywords: Kubernetes, CI/CD, System design, Observability" width="100%" />
</td>
</tr>
<tr>
<td width="40%" valign="middle">
<h3>A score you can move</h3>
Six graded dimensions and one overall score, computed on the server with a <a href="#how-the-score-is-computed">fixed formula</a>. Fix something, upload again, and see which part moved.
</td>
<td width="60%">
<img src="./docs/images/feature-score-breakdown.png" alt="Overall score of 82 with ATS match, technical depth and impact bars" width="100%" />
</td>
</tr>
<tr>
<td width="40%" valign="middle">
<h3>Roles that fit</h3>
Live listings from public job boards, ranked against the skills and experience found in your resume.
</td>
<td width="60%">
<img src="./docs/images/feature-matched-roles.png" alt="A matched role with a fit score, the reason it fits and a skill to build" width="100%" />
</td>
</tr>
</table>

- **Reads the file like an ATS** — the PDF's own text layer first, OCR only for scans and images
- **Retries are free** — an idempotency key means one upload is charged once
- **Failures are refunded** — automatically and exactly once, even after a crash or a deploy
- **Keeps a history** — every report is saved, so you can compare one draft with the next
- **Repeat uploads are instant** — the same file is served from its saved report, free for the same account
- **Tested against a real database** — 80+ backend tests, including credit races and crash recovery

## Why ResumeZen?

Most resume checkers hand back a number and a list of generic tips. A number
without reasons can't be acted on, and a tip like "use action verbs" doesn't
say which line is the problem.

ResumeZen marks the page the way a recruiter would: this line claims impact
with no figure, this one says what you were assigned and not what you did,
these keywords are missing for the role you are aiming at. Then it scores the
result, so the next upload shows which part moved.

The score is not a single opinion from a model. The model grades six
dimensions, the reply is validated, and the overall number is computed on the
server with fixed weights, so the same grades always give the same score.

## How an analysis works

An analysis takes anywhere from a few seconds to over a minute, depending on
which model answers. That is too long to hold an HTTP request open, so the
upload returns immediately with a job id and the work happens in the
background.

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant C as React client
    participant A as Express API
    participant W as Worker
    participant M as MongoDB
    participant X as Cloudinary · OCR · Groq

    U->>C: Choose a resume
    C->>A: POST /api/resume/analyze-upload (Idempotency-Key)
    Note over A: Verify JWT, then identify the file by its bytes
    A->>M: Create job, unique per user and key
    A->>M: Reserve credit: decrement and record the job id in one update
    A-->>C: 202 Accepted with jobId
    A-)W: Enqueue

    par
        W->>X: Store the file in Cloudinary
    and
        W->>X: Extract text: PDF text layer, OCR only as fallback
    end
    Note over W: Refuse documents that are not resumes
    W->>X: Call the model chain, hard deadline per model
    X-->>W: Scores for six dimensions
    Note over W: Validate the reply, compute the overall score
    W->>M: Save report, mark job succeeded, settle credit

    loop every 2 to 5 seconds
        C->>A: GET /api/resume/jobs/:id
        A-->>C: Current stage, then the report
    end
    C-->>U: Scored report
```

### Job lifecycle

Every job ends in exactly one of two states, and each has a guaranteed side
effect: a succeeded job keeps its credit spent, a failed job gets it back.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> queued: upload accepted,<br/>credit reserved
    queued --> processing: worker slot free
    processing --> succeeded: report saved
    processing --> failed: unreadable · not a resume ·<br/>models unavailable · error
    queued --> failed: shutdown
    processing --> failed: shutdown · heartbeat lost

    succeeded --> [*]: credit settled
    failed --> [*]: credit refunded,<br/>file and report removed
```

### How the score is computed

The model grades each dimension from 0 to 100 and nothing else. The overall
score, the verdict and the risk level are computed on the server, so the same
sub-scores always produce the same result regardless of which model answered.

| Dimension | Weight |
|---|---|
| Impact and ownership | 25% |
| Keyword alignment | 20% |
| Technical depth | 20% |
| ATS parseability | 15% |
| Clarity | 10% |
| Risk signals | 10% |

| Overall score | Verdict | Hiring risk |
|---|---|---|
| 75 – 100 | Pass | Low |
| 60 – 74 | Borderline | Medium |
| below 60 | Reject | High |

If a model leaves out one of the optional dimensions, the remaining weights
are renormalised instead of counting the gap as zero.

## Architecture

```mermaid
flowchart TB
    user([Browser])
    spa["React SPA · Vite, Tailwind, TanStack Query<br/><i>Vercel</i>"]

    subgraph node ["Node.js service · Render · single instance"]
        direction LR
        api["Express API<br/>JWT auth · rate limits · validation"]
        worker["Analysis worker<br/>bounded queue · heartbeat · reaper"]
        api -- "enqueue job" --> worker
    end

    db[("MongoDB Atlas<br/>users · plans · jobs · reports")]

    subgraph ext ["External services"]
        direction LR
        fb["Firebase Auth"]
        cdn["Cloudinary<br/>resume files"]
        ocr["OCR.space<br/>scans, images"]
        llm["Groq, then OpenRouter<br/>model chain"]
        boards["Job boards<br/>3 public APIs"]
    end

    user --> spa
    spa -- "REST, JWT" --> api
    spa -. "sign-in" .-> fb
    api -. "verify ID token" .-> fb
    api --> db
    worker --> db
    worker --> cdn
    worker --> ocr
    worker --> llm
    api --> boards
```

The API and the worker are the same Node.js process. Sign-in goes through
Firebase; the API verifies the Firebase ID token once and issues its own JWT,
which every later request carries in the `x-auth-token` header.

## Design decisions

These are the choices that shaped the analysis pipeline, and why each was made.

| Problem | Decision |
|---|---|
| A retried upload could be charged twice | The client sends an `Idempotency-Key`. `(userId, key)` is unique in the database, so a retry resolves to the original job. |
| Two uploads racing for the last credit | The decrement is a conditional update (`creditsLeft > 0`), so only one can win. |
| A refund must happen exactly once, without multi-document transactions | The decrement and the job id are written to the plan in a single update. A refund is conditional on that id still being present, so repeating it is harmless. |
| A crash between "mark failed" and "refund" | Two writes are never atomic. A job stays `finalized: false` until its side effects are confirmed, and a reaper repeats them. |
| A deploy landing mid-analysis | Workers heartbeat. On `SIGTERM` running jobs get a grace period, then are failed and refunded. Jobs whose heartbeat stops are recovered by the reaper. |
| A slow model holding a request open | Each model call has a wall-clock deadline enforced with an abort signal. A socket-idle timeout alone is defeated by keep-alive bytes. |
| A model returning valid JSON that is not a report | The reply is validated against a schema. An invalid reply counts as a failed model and the chain moves on. |
| File storage being slow or down | The report is saved and shown as soon as the analysis is done. The file is stored alongside, retried up to three times, and its link is attached when it lands; until then the report shows "saving". If storing gives up, uploading the same file again attaches it, free. |
| Too many uploads at once | Bounded concurrency and a bounded queue. Beyond that the upload gets a `503` instead of being buffered in memory. |
| A free model tier that rations calls | Models are tried in a fixed order, strongest first. A short rate limit is waited out; a long one puts that model on cooldown until the provider's `retry-after`, so it is not asked again in the meantime. |
| Paying for the same analysis twice | Reports are keyed by the file's SHA-256 and a version derived from the prompts. The same file is served from the saved report: free for the same account, one credit and no model call for another. |
| Output tokens are the scarce resource | The model returns scores and short findings, never the resume copied back. Lists are capped, JSON is minified, and providers that support it are held to a strict schema. |

**Why an in-process worker instead of a queue service.** The app runs as one
instance and the uploaded file is held in memory, so a broker would add
infrastructure without adding durability. Job state lives in MongoDB behind
conditional updates, which means the worker can move behind a real queue later
without changing the HTTP contract.

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | React 18, Vite, Tailwind CSS, TanStack Query, React Router, Framer Motion |
| Backend | Node.js 22, Express 5, Mongoose, Zod |
| Database | MongoDB (Atlas) |
| Auth | Firebase Authentication (Google, phone) and server-issued JWTs |
| Files | Cloudinary |
| Text extraction | `pdf-parse` for the PDF text layer, OCR.space as fallback |
| Models | Groq (three models, strongest first), with OpenRouter as the backup provider |
| Tests and CI | `node:test`, GitHub Actions with a MongoDB service, SonarCloud |
| Hosting | Vercel (frontend), Render (backend) |

## Project structure

```
backend/
  config/          app wiring: middleware, routes, database, error handlers
  middleware/      JWT auth, request validation
  models/          Mongoose schemas (AnalysisJob, ResumeAnalysis, UserPlan, ...)
  routes/          HTTP endpoints
  services/
    analysisJobService.js     background jobs: worker, reaper, shutdown
    creditService.js          reserve, settle and refund credits
    textExtractionService.js  PDF text layer first, OCR as fallback
    aiAnalysisService.js      model chain with deadlines and fallbacks
    analysisSchema.js         validation of model output, scoring
    resumeText.js             length cap, "is this a resume" check
    fileType.js               file type detection by content
    uploadService.js          Cloudinary
  test/            unit and integration tests
frontend/
  src/
    pages/         landing, login, dashboard
    components/    UI, report views, graphics
    services/      API clients (upload and job polling)
    context/       auth state
    hooks/         credits, history
  DESIGN.md        design system guide
```

## API

All routes are under `/api`. Authenticated routes expect the session JWT in the
`x-auth-token` header.

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/auth/google`, `/auth/phone` | no | Exchange a Firebase ID token for a session JWT |
| `POST` | `/auth/verify-token` | no | Check a session JWT |
| `POST` | `/resume/analyze-upload` | yes | Submit a resume. Returns `202` and a job id |
| `GET` | `/resume/jobs/:id` | yes | Job stage, and the report once finished |
| `GET` | `/resume/history` | yes | Past analyses, newest first |
| `GET` | `/plans` | no | Available plans |
| `GET` | `/plans/user` | yes | The caller's plans and remaining credits |
| `POST` | `/plans/:planId/purchase` | yes | Add a plan to the account |
| `GET` | `/jobs` | yes | Open roles from public job boards |
| `POST` | `/jobs/match` | yes | Rank roles against a resume |
| `GET` `PUT` `DELETE` | `/profile` | yes | Read, update or delete the account |
| `POST` | `/support` | no | Send a support message |

`GET /health` (outside `/api`) reports uptime and the time of one database round trip.

Submitting a resume:

```bash
curl -X POST http://localhost:5000/api/resume/analyze-upload \
  -H "x-auth-token: $TOKEN" \
  -H "Idempotency-Key: $(uuidgen)" \
  -F "resume=@resume.pdf"
# 202 {"success":true,"jobId":"...","status":"queued","stage":"queued"}

curl http://localhost:5000/api/resume/jobs/$JOB_ID -H "x-auth-token: $TOKEN"
# 200 {"status":"succeeded","data":{"analysis":{"structured":{ ... }}}}
```

## Running locally

### Prerequisites

- Node.js 22 (22.3 or newer; later major versions are not supported yet)
- A MongoDB database (Atlas, or `docker run -d -p 27017:27017 mongo:7`)
- A [Firebase](https://console.firebase.google.com/) project with Google sign-in enabled
- Accounts for [Cloudinary](https://cloudinary.com/), [Groq](https://console.groq.com/) (or [OpenRouter](https://openrouter.ai/)) and [OCR.space](https://ocr.space/OCRAPI)

### Setup

```bash
git clone https://github.com/Rohan-Singhh/ResumeZen.git
cd ResumeZen

cp backend/.env.example backend/.env      # then fill in the values
cp frontend/.env.example frontend/.env

# terminal 1: API on http://localhost:5000
cd backend && npm install && npm run dev

# terminal 2: app on http://localhost:5173
cd frontend && npm install && npm run dev
```

The Vite dev server proxies `/api` to `http://localhost:5000`.

### Configuration

Backend, in `backend/.env`:

| Variable | Required | Purpose |
|---|---|---|
| `MONGODB_URI` | yes | MongoDB connection string |
| `JWT_SECRET` | yes | Signs session tokens |
| `FIREBASE_ADMIN_CREDENTIAL` or `FIREBASE_ADMIN_SDK_PATH` | yes | Service account, as a JSON string or a file path |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | yes | Resume file storage |
| `GROQ_API_KEY` and/or `OPENROUTER_API_KEY` | at least one | Model access. With both, Groq is used first |
| `OCR_SPACE_API_KEY` | yes | OCR for scans and images |
| `ALLOWED_ORIGINS` | no | Comma-separated CORS origins |
| `GROQ_MODELS`, `GROQ_REASONING_EFFORT` | no | Groq model order, and how much hidden reasoning to allow (default `low`) |
| `OPENROUTER_MODEL`, `OPENROUTER_FALLBACK_MODELS` | no | Override the backup chain without a deploy |
| `AI_PER_CALL_TIMEOUT_MS`, `AI_TOTAL_BUDGET_MS`, `AI_MAX_OUTPUT_TOKENS` | no | Model deadlines (default 45 s and 120 s) and the output ceiling (default 3,000) |
| `ANALYSIS_CONCURRENCY`, `ANALYSIS_MAX_QUEUED` | no | Worker limits (default 2 and 20) |
| `ADMIN_SEED_SECRET` | no | Enables `POST /api/plans/seed` |

Hosted model ids are retired from time to time. If a model starts failing
with a "not found" error, list what your key can use
(`GET https://api.groq.com/openai/v1/models`, or
`https://openrouter.ai/api/v1/models`) and set `GROQ_MODELS` or
`OPENROUTER_MODEL`. The server log names the model and the provider's reason
for every failed call.

Frontend, in `frontend/.env`: the Firebase web config
(`VITE_REACT_APP_FIREBASE_*`) and `VITE_API_URL`. See
[`frontend/.env.example`](frontend/.env.example).

### Setting up the external services

<details>
<summary>Firebase</summary>

1. Create a project and enable **Authentication → Google**.
2. Copy the web config from **Project settings → Your apps** into `frontend/.env`.
3. Under **Project settings → Service accounts**, generate a private key. Either
   save the file in `backend/` and set `FIREBASE_ADMIN_SDK_PATH`, or paste the
   JSON into `FIREBASE_ADMIN_CREDENTIAL`.

</details>

<details>
<summary>Cloudinary, Groq, OpenRouter, OCR.space</summary>

- **Cloudinary:** copy the cloud name, API key and API secret from the dashboard.
- **Groq:** create an API key in the console. The free plan limits each model
  separately (requests per day and tokens per minute); the Limits page shows
  your numbers, and the server logs what is left after every call.
- **OpenRouter:** optional backup. Its free models are slow and throttled, so
  it is only used when every Groq model is rate limited.
- **OCR.space:** request a free API key. It is only used for scans and images.

</details>

## Testing

```bash
cd backend
npm test                                    # unit tests

docker run -d -p 27017:27017 mongo:7        # integration tests need MongoDB
MONGODB_TEST_URI=mongodb://127.0.0.1:27017 npm test
```

The integration tests run the job pipeline against a real MongoDB, because the
guarantees they check are concurrency and crash-safety properties of
conditional updates that a mocked database cannot show:

- parallel uploads cannot share the last credit;
- the same idempotency key resolves to one job and one charge;
- every failure path refunds the credit and removes the stored file;
- a job whose process died is recovered and refunded exactly once;
- shutdown fails and refunds work that cannot finish in time;
- the upload and polling contract over HTTP, with a real PDF.

Cloudinary and the model providers are replaced with local stand-ins in tests. CI runs
the full suite on every pull request.

## Deployment

| Part | Host | Notes |
|---|---|---|
| Frontend | Vercel | Root directory `frontend`. Set the `VITE_*` variables. |
| Backend | Render | Root directory `backend`, start command `npm start`. Node version comes from `engines` in `package.json`. |
| Database | MongoDB Atlas | Indexes are created on startup. |

Two things decide how fast the deployed app feels, and neither is in the code:

- **Put the API and the database in the same region.** Every query pays one
  round trip to the database. `GET /health` reports it as `database.pingMs`:
  single digits means they are co-located, hundreds means they are not.
- **Keep the API awake.** A free instance sleeps after 15 minutes without
  traffic and the next visitor waits for a cold start. Set the repository
  variable `API_BASE_URL` to enable the keep-warm workflow, or point an
  uptime monitor at `/health`.

When a change touches the upload contract, deploy the frontend first: the
client accepts both the job response and the older synchronous one.

## Known limitations

- **Single instance.** The worker runs inside the API process and holds
  uploads in memory. Running more than one instance needs a shared queue and
  object storage for the upload.
- **Resume files are stored at public, unguessable URLs.** Private delivery
  needs signed URLs wherever the dashboard opens a PDF.
- **Plan purchase is simulated.** `POST /api/plans/:planId/purchase` grants the
  plan without taking payment; no payment gateway is integrated.
- **Free-tier capacity is finite.** When every model is rate limited the
  upload fails with a clear message and the credit is refunded. The log shows
  the remaining allowance after each call.
- **Scores depend on the model.** Server-side scoring makes the arithmetic
  deterministic, but different models can still grade the same resume
  differently. Each report records which model produced it.
- **`docker-compose.example.yml` is a starting point.** It does not pass the
  backend its required environment variables.

## License

Copyright © 2025 ResumeZen. All rights reserved.

## Contact

Questions and bug reports are welcome through
[GitHub issues](https://github.com/Rohan-Singhh/ResumeZen/issues).
