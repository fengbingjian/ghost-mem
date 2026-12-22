# GhostMem v0.1.0 architecture

## Ownership and authorization

`config.yaml` defines active projects, bindings, memberships and policy. It is loaded and validated for each request. CLI writers serialize through `coordination.db`, patch the YAML document, verify its meaning and compare the previous hash before replacing the file. A syntax or schema error blocks sensitive operations. The daemon observes edits and never rewrites configuration.

`memory.db` owns historical identities, memories, transcripts, jobs, managed files and publication state. History is for attribution and cleanup only. Unlinking removes a binding and retains the project UUID. No request obtains access from history. A same-name replacement group has a distinct UUID.

`src/config.ts` resolves canonical paths within a Git top-level or plain directory tree. The longest explicit match wins. A different Git top-level may inherit access when the common Git directory identifies one project. Nested repositories and submodules do not inherit based on their path prefix. `src/access.ts` bounds a connection by its pin, refreshed MCP roots, or a linked launch directory. Each request can narrow that set. Empty or failed root refreshes revoke access. A tool call outside the boundary fails before object retrieval. Object checks apply to individual memories and sessions as well as lists and searches.

## Data flow

| Layer | Storage and readers |
| --- | --- |
| L0 | Bounded Markdown navigation, rendered from active scopes for both projection and live injection |
| L1 | Confirmed core rows, versioned through supersession, projected per project and attached group |
| L2 | Episodic notes and a deterministic active summary per project and session |
| L3 | Denoised session turns, provenance and source cursors |

`candidate` is a status. Only explicit user text can trigger heuristic proposals. A partial unique index enforces pending fingerprint uniqueness. Rejections retain their fingerprint. `src/memory.ts` is shared by CLI, MCP and extraction. A human CLI approval supersedes a prior core version in the same transaction. FTS5 external-content tables use stable integer primary keys and insert, update and delete triggers. Quoted query tokens, CJK bigrams and single-character tokens keep punctuation and operators out of query syntax.

`dist/hook-entry.js` reads configuration and emits whitelisted UUIDv7 envelope files. The worker validates the original project and the client's transcript directory before reading. Manual ingestion is an explicit path grant. `src/worker/transcript.ts` checks identity, block hashes and a trailing anchor, holds incomplete JSONL lines and distinguishes append from rewrite. It handles snapshots and Markdown separately. Parsing, denoising and extraction are outside database write locks. A cursor conflict discards the parse and reloads the current cursor. Unchanged input produces no new extraction revision.

The ingest transaction commits turns, cursor, envelope receipt and follow-up jobs before moving an envelope. Delayed jobs have separate trigger and round keys. An active extraction job tracks desired, claimed and processed revisions. An expired worker cannot commit after losing its generation. Job output and completion share a write transaction. A later revision sends the job back to pending. Both the daemon and `flush` use `WorkerRunner`.

## Filesystem recovery

The only nested lock order is the coordination database followed by short memory database transactions. Memory uses WAL, foreign keys and `synchronous=NORMAL`. Coordination uses a rollback journal and a single daemon lease. The PID file is diagnostic. A stop request marks the lease and never kills a PID read from disk.

Projection targets include binding identity, directory and mode, scope membership, group metadata, renderer version and active core revision. History retains the old location during `pending_cleanup`. Reconciliation computes the latest target and checks on-disk hashes against persisted intent. Completed disk operations are accounted for before removing revoked files. Superseded writes are discarded. A missing delete target is complete. A conflict preserves user bytes. New files use exclusive hard links from staged siblings. Replacements use a hash check and atomic rename. SQLite identifies ownership. The Markdown tree and manifest grant no authority.

The Git publisher checks registered worktrees before adding root-anchored exclude rules, unions rules per common Git directory, checks user paths and reports inaccessible siblings. Unknown `.ignore` and `.rgignore` files remain user-owned. `git status` and `check-ignore` provide independent checks. Physical reconciliation after manual edits requires a daemon tick or `sync`. `inject` bypasses disk projections and re-renders under the latest authorized scope.

## Verification

| Tests | Acceptance scenarios |
| --- | --- |
| `test/system.test.ts` | A01–A06, A11, A18, A20, A22 |
| `test/projection.test.ts` | A07–A10, A12, A23, A24 |
| `test/worker.test.ts` | A13–A16, A25, A26 |
| `test/memory.test.ts` | A17, A19, A21 |
| `test/clients.test.ts` | A13, A19 and client installation fixtures |

Fault checkpoints are active only under `NODE_ENV=test`. Tests use disposable directories, real Git repositories, SQLite databases, independent Node processes, explicit pause/resume signals and process termination. The installation test packs the same ESM entrypoints consumed by users.
