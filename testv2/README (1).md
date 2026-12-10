# Night Watch — synthetic API regression suite

171 generated nights + the organizer's Night 0 = 172 nights, 2,147 deliveries. The fixtures cover 49 published history features and 8 built-in facts. These are independently generated tests, not the hidden grader's data.

## Run on Windows / Linux / macOS

Requires Python 3.10+; no pip dependencies. Extract the ZIP, open a terminal in `night_watch_tests`, and start your API separately.

```powershell
python run_tests.py http://localhost:8000 --level easy
python run_tests.py http://localhost:8000 --level medium
python run_tests.py http://localhost:8000 --level hard
python run_tests.py http://localhost:8000 --level extreme --parallel 4
python run_tests.py http://localhost:8000 --parallel 4 --report report.json
```

Replace the URL with your actual API base URL, without `/decide`. To test deployment:

```powershell
python run_tests.py https://YOUR-API.example --parallel 4 --report deployed-report.json
```

To isolate individual tests:

```powershell
python run_tests.py http://localhost:8000 --match H06
python run_tests.py http://localhost:8000 --match X04 --parallel 1
python run_tests.py http://localhost:8000 --match X05 --parallel 6
python run_tests.py http://localhost:8000 --match X01
```

`--level` selects exactly that level. `--parallel` controls concurrent nights; even with `--parallel 1`, rush and out-of-order waves are sent concurrently within each night. Every run uses new session IDs. The default 2 ms launch stagger is configurable via `--stagger-ms`. Use `--parallel 1` first to debug deterministic failures, then 4 or 6 to test isolation and load. A 30-request wave in four parallel nights can produce up to roughly 120 in-flight requests; this is a deliberate extra stress condition, not a stated global grader load limit.

## Contents

| Level | Nights | Deliveries | Focus |
|---|---:|---:|---|
| Easy | 7 | 46 | Official Night 0, ACKs, defaults, money-in/out, internal transfers |
| Medium | 50 | 366 | Operators, type strictness, missing/null, Unicode, parser wording, tie-breaks, event fields, integer limits |
| Hard | 9 | 113 | Holds, verdicts, capacity, freezes, validation, retries, stale sequences, simultaneous duplicates |
| Extreme | 106 | 1622 | All 57 facts/features, window edges, deep nesting, rule updates, 30-request races, parallel isolation, seeded mixed-event nights |

`cases/*.json` follows the Night 0 structure: `deliveries[].event` is the POST body; `status` and `body` are expected. `waves` controls the concurrent dispatch order. For raw malformed payloads, `raw` replaces `event`. `delay_before_s` is runner metadata and is not sent to the API. The supplied official Night 0 is copied unchanged; synthetic fixtures omit official Taka metadata because the grader's fraud labels and conditional paths are unavailable.

`generate.py` regenerates all synthetic fixtures deterministically. The expected answers are computed from explicitly authored condition trees and canonical sequence history, not by interpreting the English rule text with your API. `run_tests.py` checks HTTP status, decision, reason_codes, matched_rules, actions, balance_after, each expected fact, unexpected known facts, required explanation presence, deadline and exact duplicate response. It writes detailed failure diagnostics to a JSON report. Explanation wording is not compared except on duplicate replay. Unknown fact names are not graded. The script exits 0 if all selected deliveries pass, 1 for mismatches, 2 if health fails. Its counters are local regression checks, not official weighted marks.

## Highest-risk edge cases

- All enabled-rule feature/built-in keys must be returned even if a branch was skipped or a stop rule matched. Disabled rules and event.* keys must not be echoed.
- Every valid nonduplicate event enters history, including declined/frozen/insufficient-funds transactions; invalid, lost and duplicate events do not.
- A rolling window includes the exact lower endpoint; one second outside does not count. Whole minutes since an event are rounded down. The current event counts only for the explicitly documented inclusive features.
- The latest event with null memo makes the latest-memo fact null; do not search backwards for a non-null memo.
- `counterparty.is_new` is supplied first_seen null, not an inferred historical relationship.
- A FRAUD verdict on any earlier transfer confirms its payee even if the transfer was approved or declined. Only an open HOLD changes reserved money.
- Freeze precedes insufficient funds; credits still work on frozen accounts; HOLD capacity is global within a session and hour and does not return when a hold is resolved.
- A late event skipped after the 1500 ms gap timeout must be rejected as STALE_SEQ, while invalid events never occupy a seq. Cache duplicates permanently for the night; do not rerun rules or money effects.
- Compile valid unknown concepts as missing rather than return 422; never add custom fraud heuristics.
- Amounts, balances, and sums can exceed signed 32-bit. JSON boolean true is not numeric 1.

## Limits and interpretation

This is a synthetic fixed-oracle regression suite, not a reproduction of the official grader's branching consequence scoring. If one answer is wrong, later ledger expectations may also differ; diagnose the earliest mismatch in each night first. No API URL/source was provided, so the target API has not been run. The problem and language documents do not explicitly state how *conflicting* matched decisions should be combined or how duplicate reasons should be deduplicated; the generated expected answers deliberately avoid those ambiguous cases. Same-decision matches with different reasons are covered. Consult organizers for that ambiguity. 422 is never a correct grader answer; intentionally forcing compiler failures is not part of the scored fixtures. No finite test suite can guarantee the actual hidden score or exhaustive coverage of every English paraphrase. Check contest guidelines, deployment uptime and latency separately.

Sources: provided Night Watch Problem Statement §§5–12, 14; Rule Language §§1–2; official Night 0 JSON.
