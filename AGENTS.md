# GoldenPath frontend instructions

## Preserve the existing UI/UX

Do not change the application's appearance without the user's explicit approval.
A request to fix functionality does not authorize a redesign or additional visible
controls, labels, counters, messages, spacing, colors, typography or panel layout.
Diagnostic screenshots are evidence of a problem, not permission to redesign.
Keep functional fixes separate from visual changes and preserve the original
appearance in both expanded and collapsed RNG panel states. When a visual change
is necessary, describe it and obtain approval before implementing it.

## Routing geometry

`doors.geom` is drawing/display geometry only. Routing geometry comes from
`door_access_points.geom`; `routing_nodes.geom` is built only from those access
points, and `routing_edges_static.geom` only from routing nodes. Route output and
steps must use routing edges/access points, never raw door geometry. Guidance
images are visual aids, not routing graph vertices or edges.

## Pedestrian position estimation

- Consolidate walking position corrections in one shared estimator. Stop adding
  corrective rules, hard-coded thresholds, and exceptions for specific turns,
  doors or recordings. Reproduce the failure and identify the conflicting
  decision before changing the estimator.
- Use step length, heading changes and route geometry to estimate motion.
  Keep door authorization independent. A turn alone cannot confirm passage.
- Follow the [navigation lab replay protocol](docs/navigation-lab.fa.md)
  before changing live guidance. Report regressions as well as improvements.

## Production frontend releases

Fetch and fast-forward to GitHub `main` before preparing a production release.
Verify the full commit against the current GitHub `main` with
`pwsh -File scripts/Publish-Frontend.ps1 -CheckOnly`.
Publish through `pwsh -File scripts/Publish-Frontend.ps1`, which builds the
verified commit and requires the routing, browser, and PWA cache tests to pass
before the server activates it.
Resolve stale commits and failed checks before publishing. Keep the server's
entry-file protection enabled and use `94.101.176.78` for production checks.
Follow the [production release guide](docs/frontend-production-release.md).


# Golden Path Development Rules

## Scope
- Work only on the current local repository.
- Treat local working files as the source of truth.
- Do not create parallel projects, clones or worktrees.
- Preserve existing uncommitted changes.
- Never reset, overwrite or discard unrelated changes.
- No push, merge, deployment or database migration
  without explicit authorization.

## Token Efficiency
- Inspect only files relevant to the requested task.
- Use targeted searches and limited line ranges.
- Do not read entire large files unnecessarily.
- Do not repeatedly inspect unchanged files.
- Avoid unnecessary web searches.
- Avoid parallel agents unless explicitly requested.
- Do not reproduce source code in the response.
- Do not generate documents unless requested.
- Keep routine progress updates minimal.
- Limit final reports to 150 words unless necessary.

## Implementation
- Complete one defined milestone at a time.
- Make minimal, focused changes.
- Reuse existing functions and architecture.
- Avoid unrelated refactoring.
- Avoid formatting unchanged code.
- Do not add dependencies unless necessary.
- Preserve existing navigation policies and settings.
- Do not weaken existing tests to make them pass.

## Testing
- Add regression tests for changed behavior.
- Run targeted tests after each change.
- Show only test summaries and relevant failures.
- Run the full suite at integration milestones.
- Never claim unexecuted tests passed.

## Reporting
- Report changed files.
- Report test results.
- Report remaining risks.
- Report blockers briefly.
- Respond in Persian.


## WAPCO Local Workspace and Disk Safety

- On the owner's Windows machine the canonical checkout is `D:\pwaDevelope\haram_routing\golden_path_backend` (origin: `https://github.com/wapco-ai/golden_path_frontend.git`). Before any write, verify the Git top-level path, origin, branch, HEAD, and working-tree status. If the path or runtime mapping is uncertain, stop rather than edit another checkout. A separately authorized cloud task must use its declared checkout.
- Never create task files on drive C:, including scratch files, logs, downloads, caches, builds, backups, clones, or worktrees. Use `D:\.codex` for task-scoped scratch and caches outside the repository; keep necessary project-owned generated files in the existing authorized D: checkout. Do not change global app data or system settings.
- Use the existing source and dependency setup. Do not create parallel repositories, full-directory backups, duplicate dependencies or extra worktrees without explicit approval. Preserve existing dirty/untracked changes and never overwrite unrelated work.
- Check free space and expected storage before installs, builds, downloads or tests. Redirect process-level temporary/cache/output paths to D: as applicable (TEMP, TMP, npm_config_cache, PIP_CACHE_DIR, COMPOSER_CACHE_DIR, PLAYWRIGHT_BROWSERS_PATH). If a tool cannot avoid writing to C:, stop and use an authorized alternative.
- Track only task-created artifacts. On completion remove unnecessary artifacts created by that task after verifying their exact paths; never follow junctions or remove pre-existing files, data, secrets, backups or unrelated caches without authorization. Keep necessary evidence and deliverables on D: only. Do not create another documentation tree.
- For a bug, reproduce the original failure, fix only the confirmed cause, run the focused regression and affected existing behavior checks, and broaden testing only when shared behavior or mandatory CI requires it. Record the tested revision, passing/failing/not-run checks and blockers; test the actual user entry point when available.
- Final report: verified source path/branch, changed files, test results, artifacts retained/removed, and disk impact. No push to main, merge, deployment, or unapproved business/UI changes.
