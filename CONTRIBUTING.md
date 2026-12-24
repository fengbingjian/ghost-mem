# Contributing

Use Node.js 24+ on Linux or macOS and a recent Git with worktree support. Work with disposable `HOME` and `GHOSTMEM_HOME` directories. Use synthetic client fixtures and temporary Git repositories. Keep real credentials and transcripts out of the repository.

## Verification

Run `npm ci`, `npm run typecheck`, `npm run lint` and `npm test`. The test command builds the ESM entry points first. For a focused run, use `npm run build` followed by `npx vitest run test/core-approval.test.ts`. The package smoke check (`npm run smoke`) installs runtime dependencies and may need npm registry access.

Name test modules by feature. Add client fixtures for format changes and process tests for locking, authorization or recovery changes. Describe the affected behavior and checks in the pull request. See [architecture and verification](docs/ARCHITECTURE.md#verification) for the module list.

## Documentation and releases

Keep both READMEs aligned with the CLI, MCP and Web contracts. Use the seven category IDs from `src/taxonomy.ts`, the approval modes from `src/config.ts` and `ghostmem export --all` for workspace transfer. Record user-facing changes under `Unreleased` in `CHANGELOG.md`.

Use `package.json` as the product version source and keep the root package version in `package-lock.json` in sync. SQLite, the renderer, workspace bundles and backup manifests each have independent format versions.

Release maintainers configure npm trusted publishing for `.github/workflows/release.yml`. After the full CI matrix passes, use a tag matching `v` followed by the package version. The workflow validates the tag, reruns CI, publishes with provenance and creates a GitHub Release.
