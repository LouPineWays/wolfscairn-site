# Resource-use evidence

Issue #279 adds observation to the existing driver records, without an enforcement rule, collector, dependency or store. `node reboot.mjs report --pr 219` derives a view from the PR's existing records. `status <task-id>` includes the task view (and its Issue checkpoint records); `report <campaign-id>` includes campaign planning/verification evidence and a separate resource view for each task. Campaign-level resources are not a campaign total: read task views alongside them. These views are evidence, never authority; Issues, PRs, commits and `report` retain their existing roles.

Read time and tokens together, alongside retry/rework and verified completion. A token reduction with greater elapsed time can move cost elsewhere. Compare equivalent run kinds, versions, coverage and sample counts. Missing values are `null`, labelled `unavailable`, never zero; real numeric zero remains observed. A metric has `samples` and `expected`; a partial sum is unavailable, with coverage retained. An empty phase does not establish that no work occurred.

| Measure | Classification and source | Limits |
| --- | --- | --- |
| Model calls | observed, one captured `claude()` result per call | Legacy records can combine several calls, so their count is unavailable. Failed calls that never return a result have no resource sample. |
| Call wall time | observed, monotonic clock around the Claude process | Includes process overhead; not whole-phase wall time, and not summed with nested calls. No historical timestamps are used to manufacture durations. |
| Provider duration, API duration, turns | observed when numeric fields exist in the terminal result | Missing provider fields stay unavailable. |
| Top-level tokens | observed, terminal `usage` input/output/cache fields; legacy `tokens` | Input includes cache creation and reads. Excludes subagents. Legacy values reflect the old driver's normalization; original components are unavailable. |
| Whole-tree per-model usage | observed, projected numeric `modelUsage` fields per call | Includes subagents; kept separate from top-level tokens. Never add the two. Model calls are CLI invocations, not per-model API requests. |
| USD | estimated, provider `total_cost_usd` (list price), legacy record `cost` | Neither subscription spend, billing nor allowance. New call estimates exclude separately spawned sessions; legacy work cost may include them. Existing budget accounting is unchanged. |
| Phase attribution | observed, record type/kind: plan → discovery/retrieval, work → implement, correction → retry/rework, audit/verification → review/audit | Discovery means the planning call only. Retrieval inside implementation/review and standalone test/coordination phases are unavailable. A phase row measures attributable calls, not every activity in that phase. |
| Retry/rework | observed count of recorded step failures plus correction work records | Counts events, not unique incidents; failures without results may consume unmeasured resources. |
| Verified useful completion | observed only with final `merged` and `postCheckOk` booleans | Bounded proxy: merge and check passed, not proof of all usefulness. Absence is unavailable. |
| Founder interventions | observed checkpoint release count (a delegated clearance is not one) where records are supplied | Partial evidence, not all founder contacts. No release record means unavailable, not zero. |
| Founder minutes / wait | unavailable | Elapsed checkpoint gaps do not measure active founder minutes. |
| Provider allowance | unavailable | No verified allowance-consumption field. A `rate_limit_event` type alone is not a quota measurement. |
| Interactive work | unavailable by default | Optionally state a by-hand figure as estimated, with method and coverage; never mix it with observed driver results. |

Only numeric result fields are projected at `claude()`; prompts, transcripts, arbitrary event payloads and rate-limit payloads are not added to records. Existing delegation evidence remains separate. No hook, statusLine or SessionEnd collector is introduced. Spawned-session token/time coverage is unavailable; this implementation does not read transcripts for telemetry. A future separately authorized transcript reader would need message-id deduplication.

## First baseline (n = 1 attempted run)

Source: ordinary driver PR #219, records read 2026-11-11. The numeric projection in `records/issue-279/pr-219.json` is replayed by `test/telemetry.test.mjs`. This is an incomplete legacy `work N` attempt, not a representative successful run or an interactive session. It includes one implementation record, a driver-only audit, one step failure and an escalation.

| Phase | Call wall time | Top-level input (with cache) | Top-level output | Estimated USD |
| --- | --- | --- | --- | --- |
| implement | unavailable | 1,298,927 observed | 18,818 observed | 1.0381767 estimated |
| review/audit | unavailable | unavailable (driver-only audit, no model call) | unavailable | unavailable |
| discovery/retrieval, test, delegation/coordination, retry/rework, founder wait | unavailable | unavailable | unavailable | unavailable |

Implementation dominates all **recorded** model tokens and estimated cost in this attempt. Which phase dominates time is unavailable. Retry/rework has one observed failure event; no correction-call resource record exists. Verified useful completion and founder intervention count are unavailable; the recorded escalation establishes this attempt stopped. Interactive spend and provider allowance are unavailable. Standalone test time and retrieval share cannot be reconstructed.

The old driver discarded terminal results' duration, turns and model usage. Reading the real record confirms these are absent, but cannot establish which keys non-streaming JSON returned. No authenticated live Claude run was available in this environment; no paid probe was run. Synthetic fixtures verify both supported output parsing paths, not a real provider response. This is an explicit evidence gap: C2 cannot demonstrate an observed historical per-phase wall-clock baseline. Future ordinary authorized driver runs will retain numeric fields when present and measured process elapsed time even when provider durations are absent. Revisit time dominance with comparable new runs, keeping this legacy n=1 baseline separate. The old cross-repository stream probe described in #279 establishes stream fields only; no unrecorded rate-limit payload or JSON field is inferred.

For #282, discovery/retrieval share is unavailable inside calls in both this driver baseline and interactive work. Optional session estimates remain estimated and separate. #227/#228 may cite the view as labelled evidence when assessing improvements; no automatic retrospective, new Issue, optimization stage or authorization follows from it.
