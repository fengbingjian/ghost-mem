# Contributing

Use Node.js 24+ on Linux or macOS and a recent Git with worktree support. Run `npm ci`, `npm run typecheck`, `npm run lint` and `npm test`. Tests build the ESM entrypoints first. For focused runs, rebuild with `npm run build` and use `npx vitest run -t A23`. The pack smoke test installs runtime dependencies using npm, which may require registry access.

Use a disposable HOME and GHOSTMEM_HOME for development. Never check in real client credentials or transcripts. Add fixtures for client format changes and process tests for any changes to locking, authorization or recovery. Prefer minimal reproductions using temporary Git repositories. Include the affected acceptance IDs, commands run and any compatibility implications in pull requests.

For release maintainers, configure npm trusted publishing for release.yml and push a matching version tag only after the full matrix is green. The workflow validates the tag, reruns CI, publishes with provenance and creates a GitHub Release.
