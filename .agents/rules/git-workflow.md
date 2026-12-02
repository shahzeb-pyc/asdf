# Agent Git & Version Control Guidelines

## 1. Branching Strategy
- Direct commits to `main` are strictly forbidden. All modifications must be delivered via dedicated feature branches.
- Branch naming convention: `<type>/<spec-id>-<short-description>`
  - Examples: `feat/005-publishing-engine`, `fix/002-jwt-expiry`, `chore/001-deps-upgrade`.

## 2. Commit Message Standards
Follow Conventional Commits:
- `feat(scope): add new capability`
- `fix(scope): resolve bug or edge case`
- `refactor(scope): internal reorganization without behavior change`
- `test(scope): add or improve test coverage`
- `docs(scope): updates to specs, plans, or documentation`

## 3. Commits on the Feature Branch
- Work happens on a dedicated feature branch in its own isolated worktree (one worktree per agent, strict file ownership). Commits on that branch — including hourly `wip:` checkpoints — need no per-commit approval; the approval gates are the mockup confirmation, the preview approval (when previews are active), and the merge tap.
- **Local checks before PR (package-scoped)**: the affected packages' checks (build, lint, typecheck, test) run locally until green before the PR opens. The full-repo build/test suite is NOT run locally; it runs in remote CI upon PR creation.

## 4. Pull Request Requirements & Creation Gate
- **PR creation**: the PR opens after local green (and preview approval, when previews are active) — no separate ask is needed once those are satisfied. (Backend-only work has no preview; its PR opens after local green.)
- **Atomic Diffs**: Net pull request diffs must remain strictly under 150–200 lines of code.
- **Traceability**: Reference the active specification ID from `specs/` and associated GitHub Issue (`Closes #X`).
- **Local checks before PR (package-scoped)**: the affected packages' checks run locally until green before the PR opens. The full local build/test suite (`pnpm turbo run build lint typecheck test`, `cargo check`) is NOT run locally; full validation runs in GitHub Actions CI upon opening the Pull Request.

## 5. Documentation Synchronization in the Same PR (Never Separate Docs PRs)
- All documentation updates under `docs/` (e.g., updating roadmap milestone statuses in `docs/foundational-knowledge.md`, architecture diagrams, environment configurations, and API contracts) MUST ALWAYS be included and committed directly in the SAME Pull Request as the feature, fix, or code modifications.
- AI agents and engineers MUST NEVER create separate, standalone Pull Requests solely for documentation synchronization. Code and documentation must ship together atomically in one PR.

## 6. PR Merging & Quality / SonarQube Gates
- **Standard Feature Merges**: Require explicit human approval before executing `gh pr merge`.
- **No auto-merge**: GitHub-issues PRs merge only on explicit human approval, same as any other PR. Merging requires:
  1. All GitHub Actions CI checks (`CI Quality Gates/Build, Lint, Typecheck & Test`) pass cleanly with 100% success and zero errors.
  2. All SonarQube Cloud quality gate scans (`.github/workflows/sonar.yml`) pass cleanly with zero blocking issues before merging.
  3. An independent verification (a separate read-only agent, never the builder) says MERGE.
- Previews are paused (see `.agents/AGENTS.md` §5): do not surface preview links for any PR until the owner asks again.
- **Post-Merge Main Repo Checks (Supabase Migrations Gate)**: If a merged Pull Request includes any SQL migration files under `supabase/migrations/**`, the agent MUST check the status of post-merge deployment on `main` (specifically inspecting check-runs on `main` via `gh api repos/:owner/:repo/commits/main/check-runs --jq '.check_runs[] | select(.app.slug == "supabase")'` for the Supabase deployment check) and verify that database migrations apply with 100% success and 0 errors. If the deployment fails, the agent must immediately inspect the failure logs and remediate any database migration failure. If a PR does NOT contain SQL migration files, post-merge migration checks on `main` MUST be skipped.
