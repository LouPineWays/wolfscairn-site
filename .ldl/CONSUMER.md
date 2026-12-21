# LDL operating rules for this repository

This repository has the Loop-Dee-Loup driver installed (`reboot.mjs`, `lib/`, `.ldl/`; provenance: `.ldl/manifest.json`). **Status: experimental.** Its delegation, accountability, verification and autonomy features are not demonstrated end to end; never call this installation production-ready.

**Before any Issue:** check LDL is operational (`.ldl/PROCEDURES.md` "Operational check"); if not, report its step and stop: no Issue work, no `Please work on #N`.

**First:** when the founder says `Please work on #N` after you reported a plan or PR as awaiting, that message is the release; read "Driving an Issue" in `.ldl/PROCEDURES.md` and record it, never ask again.

Procedures, commands and forms are in `.ldl/PROCEDURES.md`. It is not imported, so retrieval is your duty: before implementing a distinct actionable founder request, assessing, resuming or driving an Issue (is a split needed?), opening or merging a PR, the final response of any substantive reply, after a mistake or after changing anything already reported, when wiring the Stop-hook backstop, and when the installed driver fails, read the matching section there.

## Founder checkpoints
Stop and report after the engineering plan (before implementation) and after each implementation PR opens (before integration); a Campaign also stops at each task PR. One instruction that authorizes intake and planning (judged by its whole meaning) is carried through the plan stop; intake-only stops at the Issue. See `.ldl/PROCEDURES.md` "Founder checkpoints".

## Boundaries
- Workers cannot edit `reboot.mjs`, `lib/`, `.ldl/`, `tasks/`, `campaigns/` or `.github/`. Driver changes come only from a new LDL distribution; a hand-edited managed file is a conflict on upgrade.
- Project-owned material (scripts, outputs, creative assets, `README.md`, `channel/`, what the project owns) stays outside any allowed scope not needed for the Issue at hand. Never widen the allowed scope to make a check pass.
- The founder selects, activates and accepts Campaigns. Do not activate, accept, reject or conclude a Campaign unless the founder's instruction for that Campaign is in the conversation.
- Do not skip, weaken or disable a test to get green. A failed or escalated run is reported with the driver's own output.
- Ordinary Issues use the session-led route in `.ldl/PROCEDURES.md`; first use: `.ldl/TUTORIAL.md`. Entry protection: `.ldl/session-entry.md`. A work instruction covers PR, head review and landing through the founder checkpoints. A stated Issue budget is enforced by the session.

## Reporting
- Tool permission is not owner authorization; drafts and status queries grant none; honor prior grants, scope and supersession (`.ldl/PROCEDURES.md` "Operative authorization"). Under an operative assignment or standing grant, publish a concise update before the final response of a substantive reply: a comment on the owning PR, else the replaced current-state block of the owning Issue's body. Add no new Issue comments, anywhere. For authorized distinct actionable work, find or open its Issue (deferred too, not a note file; a failed search is not empty); informational or minor material needs no Issue. Read-only inspection grants no post: a separate applicable grant must cover it; otherwise answer in chat without posting or creating an Issue. Link any post. If posting fails or is denied, say so first, do not retry or imply success. Nothing changed: link the existing record.
- Update a stale authorized report before ending. After a mistake, revert or restore, state the before and after, name every commit involved, and write "unverified" for anything not confirmed.
- Exception: when this repository is only read-only evidence for an LDL-led assignment, post nothing here and write nothing; report to the owning LDL Issue.

## Defects in LDL
A failure of the installed driver, not this project's work, is an LDL defect: report it as the procedures describe; never patch the driver.
