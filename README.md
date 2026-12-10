# Night Watch — Byte City Bank Real-Time Fraud Rule Engine

**Team:** Team NSA  
**Competition:** RUET CSE Fest 2K27 · Byte City AI Hackathon (Mission 01 — Preliminary Round)  
**Stack:** NestJS 11 · TypeScript (`strict: true`) · Express · Zod · Gemini OpenAI-Compatible API

---

## Live Deployment

- **Base URL:** `https://nightwatch.saasfactry.com`
- **Deployed Commit on Live:** `fab5741` (`fab57417610bb51332717f96de4252d1b2c4c7c4` — initial commit on `main`)
- **Note:** The production VPS instance runs directly off commit **`fab5741`**. Subsequent commits on `main` only remove the local `test/` and `testv2/` directories and update documentation; all application source (`src/`), dependencies (`package.json`, `package-lock.json`), and compiler configuration (`tsconfig*.json`) remain unchanged from `fab5741`.

Night Watch is a real-time fraud rule compiler and transaction decision engine built to the Byte City Bank API contract (`GET /health`, `POST /decide`) and Rule Language specification (`problem_set/`). Every event of a simulated banking night is validated, ordered per session (`seq`), evaluated against live natural-English fraud rules, and settled accurately under concurrent burst loads, out-of-order arrivals, dropped sequences, duplicate deliveries, and mid-night `RULES_UPDATE` transitions.

---

## Architecture

```text
src/
├── main.ts                                 # Strict JSON body parsing, security headers, 400/413/415 guards, bootstrap
├── app.module.ts                           # Root NestJS module & Zod-validated configuration
├── config/
│   ├── configuration.ts                    # Typed config loader & multi-key parser
│   └── env.validation.ts                   # Strict Zod environment schema & safe defaults
├── common/
│   ├── errors/domain.exception.ts          # Canonical HTTP error exception ({ error: "<CODE>" })
│   ├── filters/global-exception.filter.ts  # Redacted error envelope mapper (never leaks internals/keys)
│   ├── interceptors/request-id.interceptor.ts
│   └── utils/
│       ├── json-safety.util.ts             # Iterative deep-nesting/prototype-key guard & canonicalJson
│       └── redact.util.ts                  # API key / Bearer token / path / stack sanitization
└── modules/
    ├── health/
    │   └── health.controller.ts            # GET /health -> 200 {"status":"ok"}
    ├── night-watch/
    │   ├── night-watch.controller.ts       # POST /decide
    │   ├── session-manager.service.ts      # Session isolation, concurrent SESSION_START coalescing, deadline wiring
    │   ├── night-session.ts                # Per-session seq ordering, gap_timeout_ms timers, idempotency, ledger, holds, verdicts, freezes
    │   ├── event-validator.ts              # 15 event schemas, Dhaka +06:00 timestamps, strict safe-integer/enum checks
    │   └── feature-calculator.ts           # All 36 event.* fields, 8 built-in facts, and 49 windowed/history f.* features
    ├── rules/
    │   ├── keyword-table.ts                # Canonical event types, fraud reasons, event.*, built-in, and f.* keyword sets
    │   ├── rule-ast.types.ts               # AST interfaces (including BigInt whole-number support)
    │   ├── rule-ast.schema.ts              # Strict Zod AST schema validator
    │   ├── rule-evaluator.ts               # Priority/code-point ordering, strict missing/type rules, Bangla NFC + contains_any
    │   └── rule-grammar-parser.ts          # Deterministic Rule Language §1.7 local parser (<1 ms)
    └── ai/
        ├── ai.types.ts                     # Provider & DI transport interfaces
        ├── prompt-registry.service.ts      # Prompt builder & quote-preserving text normalization
        ├── rule-compiler.service.ts        # Hybrid compiler, SHA-256 LRU cache, 4-rule batching, 1-shot repair & grounding sanitizer
        └── openai-compat.provider.ts       # Multi-key round-robin splitting, 429/503/timeout failover, model rotation & circuit breaker
```

---

## Core Engineering Features

### 1. Hybrid Rule Compilation & Exact Semantics
- **Deterministic Local Fast-Path (`RULE_COMPILER_MODE=hybrid`):** Rules following Rule Language §1.7 wording compile locally in `< 1 ms` via [`rule-grammar-parser.ts`](src/modules/rules/rule-grammar-parser.ts) with zero AI API calls. Supports backtracking over nested conjunctions (`both ... and ...`, `either ... or ...`, `all of these:`, `any one of these:`, `it is not the case that`), typed literals (`"the string \"7000\""`, `"the number 1"`), exact string literals (preserving whitespace, NFKC characters, and non-Latin scripts verbatim), and whole numbers exceeding `Number.MAX_SAFE_INTEGER` via `BigInt`.
- **LLM Fallback & Grounding:** Paraphrased or free-form English rules outside the deterministic parser route to [`rule-compiler.service.ts`](src/modules/ai/rule-compiler.service.ts), backed by:
  - Per-rule SHA-256 LRU cache (`AI_CACHE_MAX_ITEMS=1000`, 48h TTL) and in-flight deduplication across concurrent requests and `RULES_UPDATE` prefetches.
  - Small-chunk parallel batching (`BATCH_THRESHOLD=3`, `BATCH_CHUNK_SIZE=4`) to stay well under the 8-second `/decide` timeout.
  - Strict Zod schema checks, outcome grounding (`stop`, `freeze`), 1-shot repair, and deterministic semantic grounding guards (`event.memo` vs `f.last_memo`, unlisted window protection, quote verbatim restoration).
  - Hard `Promise.race` deadline budget (`7100 ms`) returning clean `422 {"error":"COMPILATION_FAILED"}` if compilation fails while preserving night continuity per §1.8.

### 2. Concurrency, Ordering & Idempotency
- **Strict Session Isolation:** Every `session_id` has its own isolated [`NightSession`](src/modules/night-watch/night-session.ts) holding independent balances, holds, freezes, confirmed-fraud sets, rulesets, and history.
- **Out-of-Order Buffering & Gap Timeout:** Higher `seq` events wait cleanly in `pendingBuffer` and execute serially (`seq = 1..N`). Missing slots start `gap_timeout_ms` timers (`unref`-safe); skipped slots reject late arrivals with `409 STALE_SEQ`.
- **Idempotency & Mismatch Detection:** Duplicate deliveries (whether buffered, post-`RULES_UPDATE`, or post-`422`) return the cached original response via `canonicalJson` comparison; conflicting payloads for an existing `seq` return `409 PAYLOAD_MISMATCH`. Invalid `400` deliveries change no state and do not consume `seq`.
- **Opportunistic `RULES_UPDATE` Prefetch:** Out-of-order `RULES_UPDATE` events pre-compile in the background upon arrival so queued sequential waves do not stall past `8 s`.

### 3. Bank Mechanics & Feature Engine
- **7-Step Money Pipeline:** `SALARY_CREDIT` / `REMITTANCE_IN` (always credited, even to frozen accounts) -> `ACCOUNT_FROZEN` -> `INSUFFICIENT_FUNDS` -> Rule Engine (lower `priority`, ascending code-point `id` tie-break) -> `HOLD_CAPACITY_EXCEEDED` by Dhaka clock hour (`YYYY-MM-DDTHH`) -> `FREEZE` action -> balance application.
- **Full Fact & Feature Coverage:** Implements all 36 `event.*` fields, all 8 built-in facts (including `counterparty.first_seen_days`, `txn.amount_pct_of_monthly_avg`, `counterparty.mins_since_beneficiary_add`, `counterparty.confirmed_fraud`), and all 49 `f.*` historical features with closed `[t - W, t]` Dhaka timestamp bounds, reporting strictly the built-in facts and features referenced by enabled rules.

---

## API Endpoints

### `GET /health`
Returns `200 OK`:
```json
{ "status": "ok" }
```

### `POST /decide`
Accepts one JSON event envelope and returns:
- **`200 OK`** on valid events:
  - Money events: `{ decision, reason_codes, matched_rules, actions, balance_after, facts?, explanation }`
  - Non-money events (`SESSION_START`, `SESSION_END`, `RULES_UPDATE`, `ANALYST_VERDICT`, `LOGIN`, `SIM_SWAP`, `DEVICE_CHANGE`, `PASSWORD_RESET`, `BENEFICIARY_ADD`): `{ decision: "ACK", reason_codes: ["NONE"], matched_rules: [], actions: [] }`
- **`400 Bad Request`**: `MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`
- **`409 Conflict`**: `PAYLOAD_MISMATCH`, `STALE_SEQ`
- **`422 Unprocessable Entity`**: `COMPILATION_FAILED`

---

## Quick Start & Deployment

### Prerequisites
- Node.js `>= 22`
- npm

### Installation & Configuration
```bash
npm install
cp .env.example .env
```

Configure production environment variables in `.env` (or your hosting provider dashboard — **do not commit `.env`**):

| Variable | Description | Recommended Production Value |
|---|---|---|
| `PORT` | HTTP listening port | `3000` (auto-reads platform `PORT`) |
| `NODE_ENV` | Runtime environment | `production` |
| `AI_PROVIDER` | LLM backend (`gemini` \| `openrouter`) | `gemini` |
| `RULE_COMPILER_MODE` | `hybrid` (local §1.7 + AI) or `ai-only` | `hybrid` |
| `GEMINI_API_KEYS` | Comma-separated API keys for round-robin & failover | `<key1>,<key2>` |
| `GEMINI_MODEL` | Primary Gemini OpenAI-compat model | `gemini-3.5-flash-lite` |
| `GEMINI_FALLBACK_MODEL` | Comma-separated fallback models | `gemini-flash-lite-latest,gemini-3.5-flash,gemini-3.6-flash` |
| `AI_TIMEOUT_MS` | AI request timeout budget (ms) | `6200` |
| `AI_MAX_PARALLEL_CALLS` | Max concurrent rule compilations | `16` |
| `AI_MAX_RETRIES` | Retries per key when no other key exists | `1` |
| `RATE_LIMIT_ENABLED` | Optional HTTP rate limiting | `false` |
| `API_AUTH_ENABLED` | Optional `x-api-key` / Bearer auth | `false` |

### Build & Run
```bash
npm run typecheck
npm run build
npm run start:prod
```

---

## Verification

Local `test/` and `testv2/` directories were removed after verifying the application codebase (`src/` unchanged since live commit `fab5741`, which retains the full test suites in Git history with `test:unit` 9/9, `test:adversarial` 8/8, `test:advanced` 3/3, and `test:v9` 4/4 passing).

To verify the build and live service endpoints:

```bash
# Type-check and compile production build
npm run typecheck
npm run build

# Verify health endpoint
curl https://nightwatch.saasfactry.com/health
# Expected: {"status":"ok"}
```
