# First useful LDL cycle (experimental)

Use a repository and a small task you are authorized to change. Installing LDL does not authorize a consumer trial, creating an Issue/PR elsewhere, or merging anything. This tutorial stops at both founder checkpoints and approves or merges nothing. First read `.ldl/CONSUMER.md` and the matching sections of `.ldl/PROCEDURES.md`.

**0. Make LDL operational (once, before anything else).** Installing changes files on one branch; a new session starts from the repository's default branch and sees only what is there. The install is finished only when its pull request is merged into the default branch. Then, from a fresh checkout or clone of the default branch, run `node .ldl/ldl.mjs verify --route session` and read `operational`: you want `operational: YES`. `NO` or `UNKNOWN` names the one step left. Do not prepare an Issue, and do not give "Please work on #N", before that: the first consumer trial recorded exactly that failure (work done in a session that had never loaded LDL, so no release, review or closure was recorded).

Then run `node .ldl/ldl.mjs verify --route session` again for the rest of what it reports. This checks integrity, loadability, the AGENTS.md pointer and tool presence. It does not prove authentication, fresh-session instruction discovery, automatic duplicate protection or a working task cycle. See the compatibility facts in `docs/INSTALL.md` in the LDL source, or `.ldl/LDL-README.md` section 3. A missing prerequisite or permission is a blocker to report, never a reason to silently change execution providers.

1. **Prompt → Issue and plan.** Give the agent this prompt, replacing `<small task>`:

   > Prepare an LDL Issue for <small task> in this authorized repository. First find and continue any existing owning Issue or PR. Read the installed LDL rules and procedures. Run the ownership claim before planning. Record the intended outcome, approach, binding constraints, observable completion criteria, risks and expected implementation PR count in an Engineering plan section. Run the checkpoint command, read back the awaiting record and report its plan hash. Stop at Checkpoint 1; implement nothing.

   The observable record is an Issue with `## Engineering plan` and `node reboot.mjs checkpoint N` output `AWAITING_FOUNDER`, `ready:true`. Inspect `ckpt/issue-N`: the newest commit message carries the exact plan hash and awaiting state. Exit 7 is the intended checkpoint stop, not a failed task. A prompt alone is not a release.

2. **Founder instruction → implementation PR.** Review the plan. For an unchanged ordinary single-PR plan already reported, give the agent:

   > Please work on #N.

   Replace N with the actual Issue number. For a multi-PR plan, explicitly approve the plan revision/hash and say to release Checkpoint 1. The agent quotes the actual instruction to `node reboot.mjs release N --by "<instruction>"`, reads back the released record, continues the ownership claim and uses the ordinary session-led route. It runs meaningful checks, commits only the authorized files and opens one PR with `Implements #N` and `<!-- ldl-author <unique-session-id> -->`. It runs `node reboot.mjs checkpoint --pr P`, reads back `ready:true` at the full PR head, reports evidence and limitations, then stops at Checkpoint 2. Do not run a model-backed task driver as a substitute for this route. Do not write a synthetic release or review.

   Inspectable markers: the Issue's real plan hash and awaiting/released `ckpt/issue-N` chain, ownership claim, PR author marker, exact changed files/checks, and PR Checkpoint 2 at the held head. Markers are claims to inspect against git and GitHub; their presence alone does not prove LDL direction or independent verification. Compare with an ordinary change lacking these records. Record fresh-session instruction discovery as observed, not inferred from the pointer file. An independent participant must inspect the cycle before it is called demonstrated. Record interventions, elapsed time, cost (or unmetered), friction and untested capabilities. No tutorial merge.

3. **Review the installation changes before committing.** The installer also supplies this prompt:

   > Review the uncommitted changes LDL's installer just made, confirm they are only LDL's files and the pointer/import additions in agent instruction files, stage them by exact name and show me the staged diff. Do not commit or push until I say so.

   In AGENTS.md the pointer is a small marked block, while the other import is one physical line. Preserve the project bytes before it; verify only that block and the single import in the other instruction file were appended. The prompts do not replace the installed rules, claim safety, genuine founder releases or permission checks.

After Checkpoint 2, integration is outside this tutorial. It requires a genuine release, independent final-head review, corrections/re-review as needed, pinned landing, criterion-by-criterion verification, body reconciliation and closure only when every obligation is met. A successful first cycle is not universal-agent compatibility, full D1-D6, automatic protection, founder acceptance or production readiness.
