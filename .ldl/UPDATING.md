# Keeping LDL current from public releases

LDL publishes experimental releases in the public repository (`LouPineWays/Loop-Dee-Loup-Public`). An installed LDL can find, check and apply a newer one with `.ldl/update.mjs`, using only Node 22+, git and the public GitHub API. No private repository, token or maintainer action is involved. Nothing is committed, pushed or merged unless you choose it: only `auto`, under a grant you record, writes to your default branch.

## What you control
Create `.ldl/update-policy.json` (yours; the installer never writes it). With no file, or `"mode": "off"`, nothing is checked or changed.

```json
{ "mode": "check", "prerelease": true }
```

| Field | Meaning |
| --- | --- |
| `mode` | `off` does nothing. `check` only reports. `apply` also stages the update and (with the workflow) proposes it as one pull request you merge. `auto` lands it on your default branch without asking (see below). |
| `grant` | Required by `auto`: see below. |
| `prerelease` | Every release so far is a prerelease. They are ignored unless you set `true`. |
| `repo` | `owner/name` of the release source. Default is the public LDL repository. |
| `migrateFrom` | Only when your installed version is not a public release (for example a source install): the exact installed version you agree to move onto the public line, once, in a change you review. |

## Automatic updating (your explicit choice, off by default)
```json
{
  "mode": "auto",
  "prerelease": true,
  "grant": { "repository": "you/your-repo", "source": "LouPineWays/Loop-Dee-Loup-Public", "channel": "prerelease" }
}
```
Committing this file is your standing authorization for qualified releases of that one source and channel to update the LDL-managed files of that one repository without asking you again. It authorizes nothing else. A grant copied to another repository, or naming another source or channel, does not apply. `"channel": "prerelease"` goes with `"prerelease": true` (every release so far is experimental); `"stable"` goes without it.

- **Suspend:** add `"suspended": true` to the grant. **Revoke:** delete the grant, set `mode` to `off` or `apply`, or delete the workflow. A change on your default branch also stops an update already in progress, because landing requires the same base commit it was staged from.
- It runs only through the workflow below: two read-only jobs derive the update independently, and a third job with write access derives it again, without running anything the release ships, and fast-forwards the default branch with one commit.
- A release is applied automatically only when its public tag tree also covers the installer, the updater and the bundle itself. Older releases are not.
- **If it cannot apply:** branch protection or a ruleset that refuses the push holds the update (nothing changes, the run fails). You either allow the workflow to push or use `apply`. Edited managed files defer it. Failed verification stops it before anything is written.
- **Where to look:** the run summary of the `ldl-update` workflow, the commit message on your default branch (from, to, asset digest, tag commit) and `node .ldl/update.mjs status`. GitHub notifies you of failed runs according to your settings; successful and unchanged runs need nothing from you. A commit pushed by the workflow token does not start your other workflows.
- **Undo:** `git revert` the update commit, then suspend the grant, or the next run applies it again.

## Enrolling a repository
1. If `.ldl/update.mjs` is missing (an older or source install), install a current public release once, by hand: download the release's `ldl-<version>.mjs` and `.sha256`, check the digest, run `node ldl-<version>.mjs install --dest .` (dry run), then add `--apply`, and merge it through your own review.
2. Copy `.ldl/ldl-update.workflow.yml` to `.github/workflows/ldl-update.yml`.
3. Commit `.ldl/update-policy.json` with the mode you want. If `check` answers `UNKNOWN_LINEAGE`, add `migrateFrom` with your exact installed version.
4. Run the workflow once by hand and read its summary.

## Codex hooks
The registration in `.codex/hooks.json` is made by the installer that applies a release. An update from a release that predates it is applied by the older installer, so the next updater run proposes (or lands) one further change that adds it. After `unregister-hooks`, the updater does not add them back while the installed release is unchanged; applying a later release registers the hooks of both hosts again, so run `unregister-hooks` again after it if you still want them off. Codex asks you to trust new or changed hooks before it runs them (`node lib/codex-hooks.mjs check`).

## Commands
```
node .ldl/update.mjs status          # installed version and policy; offline
node .ldl/update.mjs check           # is there a newer qualified release? writes nothing
node .ldl/update.mjs apply --manual  # apply to this working tree now (you review and commit)
node .ldl/ldl.mjs verify             # the files match the installed version
```
Exit codes: 0 nothing to do, 10 update available or staged, 2 deferred because you edited a managed file, 3 refused or unavailable, 4 failed verification (rolled back).

## What is checked before anything is written
Only releases that are published (not drafts), version-named, carry exactly the bundle and its `.sha256`, and (unless you opt in) are not prereleases. The newest is chosen only if version order and publication order agree. The release and asset ids are pinned and re-read; the bundle's SHA-256 must equal the published `.sha256` (and GitHub's recorded digest when present); the tag must be in the default branch history; and every `reboot.mjs` and `lib/*.mjs` byte must equal the reviewed public tag tree. The bundle is then treated as data and installed by the installer already in your repository; the bundle itself is never run. Checking the result loads the newly installed `reboot.mjs`, in the read-only jobs only, and the landing job runs nothing the release ships. A downgrade, an unknown starting version or a locally edited managed file is refused with nothing written, and a failed verification rolls the managed files back.

Newer releases also publish the installer and updater sources, and the bundle itself, in the tag tree; where they do, those bytes are checked too, and `auto` requires it. For an older release they are trusted on the release checksum alone, so a proposal that changes them says so and you should review those two files. The publisher and the checksum come from the same place: these checks detect damage, substitution and drift, not a compromised publisher. The workflow runs a copy of the updater taken before staging, so an updater arriving in a release is not executed in the run that installs it.

## Daily pull requests (`apply`)
The same workflow runs daily and on demand, needs no secret, and in `apply` mode opens one pull request on `ldl-update/<version>` containing only LDL-managed files. Only one proposal stays open; a stale base or a policy change defers the run. Merge it under your own review rules (an independent review of the head is recommended). To stop, set `"mode": "off"` or delete the workflow.

## Rolling back
Revert the merge commit of the update pull request (or the automatic update commit), or restore the managed paths from the earlier commit. Your instructions, config, project files and LDL work state are not managed files and are not touched by an update.
