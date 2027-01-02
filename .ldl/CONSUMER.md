# LDL operating rules for this repository

This repository has the Loop-Dee-Loup driver installed (`reboot.mjs`, `lib/`, `.ldl/`). **Status: experimental**; never call it production-ready.

**Before any Issue:** the `verify` command of `.ldl/ldl.mjs` (route `session`) must read operational `YES`. Until then hold only Issue work (`.ldl/PROCEDURES.md` "Operational check").

**First:** when the founder says `Please work on #N` after you reported a plan or PR as awaiting, that message is the release; record it, never ask again. Otherwise the prompt hook or `enter N` of `reboot.mjs` gives the next action, its commands and rules; that is enough to act.

Procedures, commands and forms are in `.ldl/PROCEDURES.md`. It is large and not imported. Before any change the hook or `enter` did not cover, and when assessing, resuming or driving an Issue (is a split needed?), print only the matching section with the `section` verb of `lib/guidance.mjs`; never read the whole file.

## Safeguards
- Two mandatory reviews against the original request: the plan before implementation, each PR before merge. The founder clears each (or `semantic`, once adopted), never you. One instruction that authorizes intake and planning ends at the plan; intake-only stops at the Issue.
- The founder alone selects, activates and accepts Campaigns.
- Never edit `reboot.mjs`, `lib/`, `.ldl/`, `tasks/`, `campaigns/` or `.github/` from a worker, weaken a test, or widen scope to pass a check. A stated Issue budget is enforced by the session.

## Reporting
- Tool permission is not owner authorization; drafts and status queries grant none. Under an operative assignment or standing grant, publish a concise update before the final response of a substantive reply: a comment on the owning PR, else the replaced current-state block of the owning Issue's body. Add no new Issue comments, anywhere. For authorized distinct actionable work, find or open its Issue (deferred too, not a note file; a failed search is not empty); informational or minor material needs no Issue. Read-only inspection grants no post: a separate applicable grant must cover it; otherwise answer in chat without posting or creating an Issue. Never reroute a denial. Say what is unverified.
- A revised plan or requirement is done only when the revision check ("Publishing a revision") shows it live on its Issue.
- When this repository is only read-only evidence for an LDL-led assignment, post nothing here and write nothing.

## Defects in LDL
A failure of the installed driver is an LDL defect: report it per the procedures; never patch it.
