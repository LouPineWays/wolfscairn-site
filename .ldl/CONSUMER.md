# LDL operating rules for this repository

This repository has the Loop-Dee-Loup driver installed (`reboot.mjs`, `lib/`, `.ldl/`; provenance: `.ldl/manifest.json`). **Status: experimental.** Delegation, accountability, verification and autonomy are not demonstrated end to end; never call it production-ready.

**Before any Issue:** check LDL is operational (`.ldl/PROCEDURES.md` "Operational check"); if not, report its step and stop: no Issue work, no `Please work on #N`.

**First:** when the founder says `Please work on #N` after you reported a plan or PR as awaiting, that message is the release; read "Driving an Issue" in `.ldl/PROCEDURES.md` and record it, never ask again.

Procedures, commands and forms are in `.ldl/PROCEDURES.md`. It is not imported, so retrieval is your duty: before implementing a distinct actionable founder request, revising a plan, assessing, resuming or driving an Issue (is a split needed?), opening or merging a PR, the final response, after a mistake or changing anything already reported, when wiring the Stop-hook backstop, and when the installed driver fails, read the matching section there.

## Founder checkpoints
Two mandatory reviews against the original request: the plan before implementation; each implementation or task PR before merge. An independent reviewer (`semantic`) or the founder clears each, never you; fix findings. One instruction that authorizes intake and planning ends at the plan; intake-only stops at the Issue. Finish: show proof and limits per requirement. See `.ldl/PROCEDURES.md`.

## Boundaries
- Workers cannot edit `reboot.mjs`, `lib/`, `.ldl/`, `tasks/`, `campaigns/` or `.github/`. Driver changes come only from a new LDL distribution (hand edits conflict).
- Project-owned material (scripts, outputs, assets, `README.md`, `channel/`, all it owns) stays outside any allowed scope the Issue does not need. Never widen it to pass a check.
- The founder selects, activates and accepts Campaigns. Activate, accept, reject or conclude one only on the founder's instruction for it in the conversation.
- Never skip, weaken or disable a test to get green. Report failed or escalated runs with driver output.
- Ordinary Issues use the session-led route in `.ldl/PROCEDURES.md`; first use: `.ldl/TUTORIAL.md`. Entry protection: `.ldl/session-entry.md`. A work instruction covers PR, head review and landing through the founder checkpoints. A stated Issue budget is enforced by the session.

## Reporting
- Tool permission is not owner authorization; drafts and status queries grant none; honor prior grants, scope and supersession (`.ldl/PROCEDURES.md` "Operative authorization"). Under an operative assignment or standing grant, publish a concise update before the final response of a substantive reply: a comment on the owning PR, else the replaced current-state block of the owning Issue's body. Add no new Issue comments, anywhere. For authorized distinct actionable work, find or open its Issue (deferred too, not a note file; a failed search is not empty); informational or minor material needs no Issue. Read-only inspection grants no post: a separate applicable grant must cover it; otherwise answer in chat without posting or creating an Issue. Link any post. If posting fails or is denied, say so first, do not retry or imply success. Nothing changed: link the existing record.
- A revised plan or requirement is done only when the revision check ("Publishing a revision") shows it live on its Issue; a local file is unpublished.
- Update a stale authorized report before ending. After a mistake, revert or restore, state the before and after, name every commit involved, and write "unverified" for anything not confirmed.
- Exception: when this repository is only read-only evidence for an LDL-led assignment, post nothing here and write nothing; report to the owning LDL Issue.

## Defects in LDL
A failure of the installed driver, not this project's work, is an LDL defect: report per the procedures; never patch it.
