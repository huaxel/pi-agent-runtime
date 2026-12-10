# Plan 003: Run one runtime CI matrix per PR revision

> **Executor instructions:** Work in an isolated checkout. Run each verification
> step and stop on a mismatch. Update this plan's row in `plans/README.md` when
> the agreed gates pass, unless the reviewer owns the index.
>
> **Drift check:** `git diff --stat d906cd1..HEAD -- .github/workflows/ci.yml`.
> If the file changed, compare the excerpts below before editing.

## Status

- **Priority:** P1 · **Effort:** S · **Risk:** LOW (wrong trigger filters could suppress required checks)
- **Depends on:** none
- **Category:** dx / CI cost
- **Planned at:** `d906cd1`, 2026-12-08

## Why this matters

The same `7dc1315` candidate SHA ran complete matrices on [feature-branch push](https://github.com/huaxel/pi-agent-runtime/actions/runs/48176015990) and [PR update](https://github.com/huaxel/pi-agent-runtime/actions/runs/48176024798). That is six hosted platform jobs for one revision. Keep cross-platform PR coverage, the `main` guard, and manual dispatch; skip only the duplicate feature-branch push workflow. Branches without PRs can run the local checks or use manual dispatch.

## Current state

`.github/workflows/ci.yml:1–5`:

```yaml
name: Runtime checks
on: [push, pull_request, workflow_dispatch]
permissions:
  contents: read
```

The `runtime` job uses Ubuntu/Node 20, macOS/Node 24, and Windows/Node 22; each runs `npm ci --ignore-scripts`, `npm run check`, `npm test`, `npm pack --dry-run`. Preserve the workflow/job names, matrix, pinned actions, and permissions. `.github/workflows/publish.yml` is a separate manual OIDC release path, not part of this plan.

Advisor preflight: the exact proposed event block passed `actionlint -` when substituted into the existing workflow in memory. GitHub reported default branch `main`, `protected: false`, and no active ruleset rules for `main` at review time. Recheck if the policy has since changed. This preflight does not prove event routing; the authorized PR observation below does.

## Commands you will need

| Purpose | Command | Expected result |
|---|---|---|
| Validate workflows | `actionlint .github/workflows/*.yml` | Exit 0 |
| Check patch | `git diff --check` | Exit 0 |
| Local runtime gate | `npm ci --ignore-scripts && npm run check && npm test && npm pack --dry-run` | Exit 0; platform-only skips allowed |
| Observe authorized hosted run | `gh run list --repo huaxel/pi-agent-runtime --workflow ci.yml --commit <head-sha> --json event,conclusion,headSha` | `pull_request` run for the newly pushed PR revision, no `push` run for the feature branch |

## Scope and Git workflow

Only `.github/workflows/ci.yml` and the plan status row are in scope. No library, tests, release workflow, branch protection, or permissions changes. Use an isolated branch such as `advisor/003-deduplicate-runtime-ci`; do not commit, push, create a PR, or dispatch a workflow without operator authorization.

## Steps and test plan

1. Check the CI names and existing branch filters. Use the existing PR checks and the two cited runs as baseline; do not generate another duplicate baseline run. **Verify:** compare the excerpt with the current source and confirm that the three job names will be unchanged.
2. Replace the short trigger list with a mapping:

   ```yaml
   on:
     push:
       branches: [main]
     pull_request:
     workflow_dispatch:
   ```

   Leave `pull_request` unfiltered to preserve its existing coverage and do not add `pull_request_target`. `push.branches` is intentionally `main` only, not tag pushes. **Verify:** `actionlint .github/workflows/*.yml && git diff --check`; both exit 0. Inspect the diff: apart from the plan index, only the event mapping should change.
3. Run the local runtime gate. When a PR push is explicitly authorized, observe its new revision after GitHub has discovered all runs. Check that the PR matrix has all three jobs and that no branch-push run was created for that same SHA. Do not merge solely to test `main`; the trigger mapping and normal merge process cover that path. **Verify:** `gh pr checks <number> --repo huaxel/pi-agent-runtime` reports the same three runtime checks, and the per-SHA workflow listing confirms a PR event only. If not authorized to run hosted CI, record that clearly rather than saying it passed.

## Done criteria

- [ ] `actionlint`, `git diff --check`, and the local gate pass.
- [ ] PR, `main` push, and manual events remain enabled; feature-branch pushes do not trigger this workflow.
- [ ] Workflow/job names and matrix unchanged; hosted observation recorded or marked pending approval.
- [ ] No changes outside scope; index status updated.

## STOP conditions and maintenance

Stop if `main` is no longer the default branch, if repository policy demonstrably requires pre-PR or tag-push checks, or if the expected PR jobs disappear. Don't fix that by changing repository settings. Revisit this rule if a second protected integration branch is introduced. Don't add CI concurrency as a substitute: it would cancel jobs after scheduling, rather than avoid the duplicate event.
