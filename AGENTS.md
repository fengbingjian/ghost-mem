# AGENTS.md

GhostMem is a single-package TypeScript CLI + stdio MCP server (Node >= 24, ESM) that stores layered agent memory in local SQLite and projects read-only Markdown into repositories. `docs/ARCHITECTURE.md` is the authoritative design/module map; `CONTRIBUTING.md` covers contribution workflow.

## Commands

- Install: `npm ci` (requires Node 24+, Linux or macOS, Git with worktree support).
- Verification order used by CI: `npm run typecheck`, `npm run lint`, `npm run build`, `npm test`.
- `npm test` has a `pretest` hook that runs `npm run build`, so a test-only change still rebuilds first.
- Focused test: `npm run build` then `npx vitest run test/<name>.test.ts` (vitest `maxWorkers: 2`, 90s timeouts; tests are heavy and use real Git repos, SQLite, subprocesses, and disposable `HOME`/`GHOSTMEM_HOME`).
- Build uses `tsup` with two entrypoints (`src/cli.ts`, `src/hook-entry.ts`), prepends a `#!/usr/bin/env node` banner, and copies `src/ui/assets/` to `dist/ui/` via `scripts/copy-ui.mjs`; `dist/` is generated and git-ignored — never edit it.
- Smoke/package check: `npm run smoke` (packs/installs the tarball and may need npm registry access). `node scripts/smoke.mjs <tarball>` accepts an existing tarball.
- Workspace/integration check after build: `node scripts/verify-opencode-workspace.mjs` (writes `artifacts/verification.json`).

## Repo specifics and gotchas

- Tests run against isolated state via `GHOSTMEM_HOME`, `GHOSTMEM_CWD`/`GHOSTMEM_PROJECT`, and `GHOSTMEM_MACHINE_ID` (test-only override); fixtures live in `test/fixtures/clients/`. Never point tests at real `~/.ghostmem` or real credentials/transcripts. Fault-injection checkpoints activate only when `NODE_ENV=test`.
- `.memory/` in this repo is GhostMem's own local projection (excluded via `.git/info/exclude`, read-only files). Do not edit or commit it; memory changes go through the DB/CLI and `ghostmem sync`.
- The seven core category IDs (`overview`, `architecture`, `conventions`, `operations`, `contracts`, `pitfalls`, `preferences`) are exact and case-sensitive, defined in `src/taxonomy.ts`; core approval modes and policy validation are in `src/config.ts`. Core writes, import previews, and UI APIs all enforce these.
- Product version comes from `package.json` (`src/version.ts`), and root `package.json` version must stay in sync with `package-lock.json`. SQLite schema (`user_version = 1`), renderer (`renderer_version = 1`), workspace bundle (`bundle_version: 1`), backup manifest (`version: 1`), and renderer/security code each have independent version checks in `src/schema.ts`, `src/db.ts`, `src/bundle/`.
- `src/memory.ts`, `src/services.ts`, `src/projects.ts`, `src/bundle/`, `src/projection/` are shared by CLI, MCP, and the Web UI; change behavior there once rather than duplicating in adapters. `src/init.ts` and `src/client-instructions.ts` handle nine client integrations and must keep JSON/TOML user entries intact.
- Projection is safety-critical: tracked paths, pre-existing files, symlinks, and sibling worktrees must never be overwritten/hidden; changes require a daemon tick or `ghostmem sync`, and `inject` re-renders live state rather than trusting disk.
- UI (`src/ui.ts`, `src/ui/assets/`) is a separate foreground process, not a daemon subcommand. It mutates state through shared services with optimistic `expectedConfigHash`/`expectedVersion`/`expectedMachineHash` checks; keep its strict auth/CSP/Origin/CSRF constraints intact.
- Docs to keep aligned with behavior: both `README.md` and `README.zh-CN.md`, `CHANGELOG.md` (add user-facing changes under `Unreleased`), and `docs/ARCHITECTURE.md`; tests are named by feature and listed in the architecture verification table.
- Releases are maintainer-only: tag `v<package.json version>` after CI passes; `.github/workflows/release.yml` republishes only on matching tags.
