import { accessSync, constants, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { Context } from './access.js'
import { groupMembers, snapshot, type Binding, type ConfigSnapshot } from './config.js'
import { coordinated, identities, transaction, type DB } from './db.js'
import { hash, now, fault } from './util.js'
import { loadMachine, machineSnapshot } from './machine.js'
import {
  checkRoot,
  containsOnly,
  errno,
  FileConflict,
  projectionDirectory,
  readFile,
} from './projection/files.js'
import {
  isIgnored,
  overrideNames,
  planExclude,
  repoAt,
  repoRelative,
  ruleFor,
  status,
  tracked,
  union,
  withoutUnmanagedPath,
  worktrees,
  type Repo,
} from './projection/git.js'
import {
  excludes,
  excludeKey,
  Journal,
  managedFiles,
  type Location,
} from './projection/journal.js'
import { attachedGroups, linkedSources, referencedTemplates, renderFiles } from './projection/render.js'
import { cleanupProjectAgentsMd, reconcileProjectAgentsMd } from './client-instructions.js'

import { recoverPendingImport } from './bundle/recovery.js'
export { renderIndex } from './projection/render.js'

interface Active {
  binding: Binding
  location: Location
  ctx: Context
  repo?: Repo
  fingerprint: string
  scopeDigest: string
  machine: ReturnType<typeof machineSnapshot>
}

interface History extends Location {
  cleanup_status: 'active' | 'pending_cleanup' | 'cleaned' | 'conflict'
  last_scope_digest: string
}

class TargetChanged extends Error {}
class BindingUnavailable extends Error {}

function requireLocation(location: Location): void {
  for (const root of [location.canonical_root_path, location.git_common_dir]) {
    if (root === null) continue
    try {
      if (!checkRoot(root))
        throw new BindingUnavailable(`Directory is unavailable: ${root}`)
      accessSync(root, constants.R_OK | constants.X_OK)
    } catch (error) {
      if (
        !(error instanceof FileConflict) &&
        !errno(error, 'EACCES', 'ENOENT', 'ENOTDIR', 'EPERM', 'ESTALE')
      )
        throw error
      throw new BindingUnavailable(
        `Could not verify directory ${root}: ${String(error)}`,
      )
    }
  }
}

function revisions(db: DB): string[] {
  return db
    .prepare(
      "SELECT value FROM meta WHERE key IN ('memory_revision', 'renderer_version') ORDER BY key",
    )
    .all()
    .map((row) => String(row.value))
}

function sameLocation(left: Location, right: Location): boolean {
  return (
    left.project_id === right.project_id &&
    left.canonical_root_path === right.canonical_root_path &&
    left.projection_dir === right.projection_dir &&
    left.git_common_dir === right.git_common_dir
  )
}

function desired(
  db: DB,
  location: Location,
  target: string,
  configHash: string,
): void {
  db.prepare(
    `INSERT INTO projection_state
    (binding_id, project_id, desired_fingerprint, desired_revision, config_hash, status, updated_at)
    VALUES (?, ?, ?, 1, ?, 'pending', ?)
    ON CONFLICT(binding_id) DO UPDATE SET project_id = excluded.project_id, config_hash = excluded.config_hash,
    desired_revision = projection_state.desired_revision + (desired_fingerprint <> excluded.desired_fingerprint),
    status = CASE WHEN desired_fingerprint <> excluded.desired_fingerprint THEN 'pending' ELSE status END,
    desired_fingerprint = excluded.desired_fingerprint, updated_at = excluded.updated_at`,
  ).run(location.binding_id, location.project_id, target, configHash, now())
}

function complete(
  db: DB,
  id: string,
  problems: Set<string>,
  mode: string,
): void {
  if (problems.size) {
    db.prepare(
      `UPDATE projection_state SET status = 'conflict', last_error = ?, updated_at = ?,
      applied_fingerprint = CASE WHEN applied_fingerprint = desired_fingerprint THEN '' ELSE applied_fingerprint END
      WHERE binding_id = ?`,
    ).run([...problems].join('\n'), now(), id)
  } else {
    db.prepare(
      `UPDATE projection_state SET status = ?, last_error = NULL, updated_at = ?,
      applied_fingerprint = desired_fingerprint, applied_revision = desired_revision WHERE binding_id = ?`,
    ).run(mode, now(), id)
  }
}

function remember(db: DB, active: Active): void {
  const { location: loc, binding } = active
  db.prepare(
    `INSERT INTO binding_history
    (binding_id, project_id, canonical_root_path, projection_dir, git_common_dir, cleanup_status, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(binding_id) DO UPDATE SET
    project_id = excluded.project_id, canonical_root_path = excluded.canonical_root_path,
    projection_dir = excluded.projection_dir, git_common_dir = excluded.git_common_dir,
    cleanup_status = excluded.cleanup_status, removed_at = NULL, updated_at = excluded.updated_at`,
  ).run(
    loc.binding_id,
    loc.project_id,
    loc.canonical_root_path,
    loc.projection_dir,
    loc.git_common_dir,
    binding.git_mode === 'mcp-only' ? 'cleaned' : 'active',
    now(),
  )
}

function tryFile(problems: Set<string>, fn: () => void): boolean {
  try {
    fn()
    return true
  } catch (error) {
    if (!(error instanceof FileConflict)) throw error
    problems.add(error.message)
    return false
  }
}

function syncExcludes(
  db: DB,
  loc: Location,
  journal: Journal,
  rules: string[],
  verify?: () => void,
): boolean {
  const common = loc.git_common_dir
  if (!common) return true
  return (
    tryFile(journal.problems, () => {
      const current = excludes(db, common)
      const own = current.get(loc.binding_id) ?? []
      if (!own.length && !rules.length) return
      const previous = union([...current.values()])
      current.set(loc.binding_id, rules)
      const next = union([...current.values()])
      requireLocation(loc)
      const plan = planExclude(common, previous, next)
      if (JSON.stringify(own) !== JSON.stringify(rules)) {
        journal.apply(
          excludeKey(rules),
          plan.file?.hash ?? null,
          plan.data,
          plan.file?.mode ?? 0o644,
          verify,
        )
      }
    }) &&
    (!rules.length ||
      JSON.stringify(excludes(db, common).get(loc.binding_id)) ===
        JSON.stringify(rules))
  )
}

function deleteOld(
  db: DB,
  loc: Location,
  journal: Journal,
  keep: ReadonlySet<string>,
  repo?: Repo,
): void {
  for (const [path, sha] of managedFiles(db, loc.binding_id)) {
    if (keep.has(path)) continue
    tryFile(journal.problems, () => {
      const verify = () => {
        if (
          repo &&
          readFile(loc.canonical_root_path, path) &&
          tracked(repo.top, repoRelative(repo, loc.canonical_root_path, path))
        ) {
          throw new FileConflict(
            `Preserving tracked file ${join(loc.canonical_root_path, path)}`,
          )
        }
      }
      journal.apply(path, sha, undefined, undefined, verify)
    })
  }
}

function pendingCleanup(
  db: DB,
  loc: Location,
  target: string,
  snap: ConfigSnapshot,
  latest: () => void,
): void {
  transaction(db, () => {
    latest()
    db.prepare(
      `UPDATE binding_history SET cleanup_status = 'pending_cleanup', removed_at = COALESCE(removed_at, ?),
      updated_at = ? WHERE binding_id = ?`,
    ).run(now(), now(), loc.binding_id)
    desired(db, loc, target, snap.hash)
  })
}

function cleanup(
  db: DB,
  loc: Location,
  journal: Journal,
  latest: () => void,
  cleanupInstructions: () => void,
): boolean {
  latest()
  let repo: Repo | undefined
  if (
    tryFile(journal.problems, () => {
      repo = repoAt(loc.canonical_root_path)
    })
  )
    deleteOld(db, loc, journal, new Set(), repo)
  syncExcludes(db, loc, journal, [])
  cleanupInstructions()
  journal.discardRemaining()
  transaction(db, () => {
    latest()
    db.prepare(
      'UPDATE binding_history SET cleanup_status = ?, updated_at = ? WHERE binding_id = ?',
    ).run(journal.problems.size ? 'conflict' : 'cleaned', now(), loc.binding_id)
    complete(db, loc.binding_id, journal.problems, 'cleaned')
  })
  return !journal.problems.size
}

function syncFile(
  loc: Location,
  journal: Journal,
  known: Map<string, string>,
  path: string,
  data: Buffer,
  repo?: Repo,
): boolean {
  const root = loc.canonical_root_path
  let applied = false
  tryFile(journal.problems, () => {
    const actual = readFile(root, path)?.hash ?? null
    if (actual !== null && actual !== known.get(path)) {
      throw new FileConflict(
        `Preserving modified or unmanaged file ${join(root, path)}`,
      )
    }
    applied = journal.apply(path, actual, data, undefined, () => {
      if (repo && tracked(repo.top, repoRelative(repo, root, path))) {
        throw new FileConflict(`Preserving tracked file ${join(root, path)}`)
      }
    })
    if (applied) known.set(path, hash(data))
  })
  return applied
}

function warn(message: string): void {
  process.stderr.write(`ghostmem projection: ${message}\n`)
}

function publish(
  db: DB,
  active: Active,
  all: Active[],
  journal: Journal,
  latest: () => void,
): void {
  const { binding, ctx, location: loc, repo } = active
  const { canonical_root_path: root, projection_dir: dir } = loc
  const known = managedFiles(db, binding.id)
  const staging = new Set<string>()
  tryFile(journal.problems, () => {
    for (const path of journal.stagingFiles()) staging.add(path)
  })
  const ownedRoot = (path: string) => known.has(path) || staging.has(path)
  const siblingOwned = (top: string, rel: string): boolean =>
    all.some((item) => {
      const other = item.location
      if (item.binding.git_mode === 'mcp-only' || item.repo?.top !== top)
        return false
      const path = relative(other.canonical_root_path, join(top, rel))
      if (path.startsWith('../') || !path) return false
      const owned = managedFiles(db, other.binding_id).get(path)
      return (
        !!owned && readFile(other.canonical_root_path, path)?.hash === owned
      )
    })
  const siblings = repo ? worktrees(repo, warn) : []
  const baselines = new Map<string, Set<string>>()
  for (const top of siblings) {
    tryFile(journal.problems, () => baselines.set(top, status(top)))
  }
  const safe = (path: string, roots = siblings): boolean =>
    !repo || withoutUnmanagedPath(roots, repo, path, siblingOwned, warn)
  const verifyRoot = () => {
    if (!containsOnly(root, dir, ownedRoot))
      throw new FileConflict(
        `Preserving unmanaged paths under ${join(root, dir)}`,
      )
    if (repo && tracked(repo.top, repoRelative(repo, root, dir))) {
      throw new FileConflict(
        `Preserving tracked projection directory ${join(root, dir)}`,
      )
    }
  }
  const previous = db.prepare('SELECT last_scope_digest FROM binding_history WHERE binding_id=?')
    .get(binding.id)?.last_scope_digest
  const scopeChanged = !!previous && previous !== active.scopeDigest
  let enabled = tryFile(journal.problems, verifyRoot)
  // A foreign destination can block the entire tree. Preserve the last
  // published layout and its ignore rules until the obstruction is removed.
  if (!enabled && previous && !scopeChanged) {
    journal.discardRemaining()
    transaction(db, () => {
      latest()
      complete(db, binding.id, journal.problems, 'degraded')
    })
    return
  }
  let override: (typeof overrideNames)[number] | undefined
  const directory = repo ? repoRelative(repo, root, dir) : dir
  if (enabled && repo && !safe(directory)) {
    warn(
      `${root} is using mcp-only because a sibling worktree uses ${directory}`,
    )
    enabled = false
  }
  if (enabled && repo && binding.git_mode === 'full') {
    override = overrideNames.find((name) => {
      const path = repoRelative(repo, root, name)
      if (tracked(repo.top, path) || !safe(path)) return false
      try {
        const file = readFile(root, name)
        return !file || file.hash === known.get(name)
      } catch (error) {
        if (!(error instanceof FileConflict)) throw error
        return false
      }
    })
    if (!override)
      warn(
        `${root} is using projection-only because no search override can be safely created`,
      )
  }

  const rules = () =>
    enabled && repo
      ? [
          ruleFor(directory, true),
          ...(override ? [ruleFor(repoRelative(repo, root, override))] : []),
        ].sort()
      : []
  const verifyRules = () => {
    if (!repo) return
    verifyRoot()
    const roots = worktrees(repo, warn)
    if (!safe(directory, roots))
      throw new FileConflict(`A sibling worktree now uses ${directory}`)
    if (override) {
      const path = repoRelative(repo, root, override)
      const file = readFile(root, override)
      if (
        tracked(repo.top, path) ||
        (file && file.hash !== known.get(override)) ||
        !safe(path, roots)
      ) {
        throw new FileConflict(
          `Search override is no longer safe at ${join(root, override)}`,
        )
      }
    }
  }

  const files = enabled
    ? renderFiles(db, ctx, dir, binding.id, active.machine)
    : new Map<string, Buffer>()
  latest()
  if (
    !syncExcludes(db, loc, journal, rules(), enabled ? verifyRules : undefined)
  )
    enabled = false
  if (enabled && repo && !isIgnored(repo.top, `${directory}/index.md`)) {
    warn(`${root} is using mcp-only because Git does not ignore ${directory}`)
    enabled = false
  }
  if (
    enabled &&
    override &&
    repo &&
    !isIgnored(repo.top, repoRelative(repo, root, override))
  ) {
    warn(
      `${root} is using projection-only because Git does not ignore ${override}`,
    )
    override = undefined
  }
  if (enabled && override) {
    const data = Buffer.from(`!${ruleFor(dir, true)}\n!${ruleFor(dir)}/**\n`)
    if (!syncFile(loc, journal, known, override, data, repo))
      override = undefined
  }
  if (enabled && !tryFile(journal.problems, verifyRoot)) enabled = false
  const keep = new Set(enabled ? files.keys() : [])
  if (enabled && override) keep.add(override)
  // Revoke stale access before publishing. Layout changes keep the previous
  // copies until every replacement, including the index, is safely installed.
  const revoke = !enabled || scopeChanged
  if (revoke) deleteOld(db, loc, journal, keep, repo)
  if (enabled) {
    const manifest = `${dir}/.manifest.json`
    const index = `${dir}/index.md`
    let ready = true
    for (const [path, data] of files) {
      if (path !== manifest && path !== index && !syncFile(loc, journal, known, path, data, repo))
        ready = false
    }
    if (ready) ready = syncFile(loc, journal, known, index, files.get(index)!, repo)
    else if (revoke) {
      // A blocked replacement must not leave revoked inline bodies readable.
      keep.delete(index)
      keep.delete(manifest)
      deleteOld(db, loc, journal, keep, repo)
    }
    if (!tryFile(journal.problems, verifyRoot)) {
      if (scopeChanged) {
        enabled = false
        deleteOld(db, loc, journal, new Set(), repo)
      }
    } else if (ready) {
      if (!revoke) deleteOld(db, loc, journal, keep, repo)
      if (!journal.problems.size) syncFile(loc, journal, known, manifest, files.get(manifest)!, repo)
    }
  }
  syncExcludes(db, loc, journal, rules())
  journal.discardRemaining()
  for (const [top, before] of baselines) {
    tryFile(journal.problems, () => {
      const after = status(top)
      for (const entry of before) {
        if (
          !after.has(entry) &&
          entry.startsWith('?? ') &&
          !siblingOwned(top, entry.slice(3))
        ) {
          warn(
            `Git status changed while checking ${top}: ${JSON.stringify(entry)}`,
          )
        }
      }
      for (const entry of after) {
        if (
          !before.has(entry) &&
          entry.startsWith('?? ') &&
          siblingOwned(top, entry.slice(3))
        ) {
          journal.problems.add(
            `Projected file is visible in Git status at ${top}: ${entry.slice(3)}`,
          )
        }
      }
    })
  }
  transaction(db, () => {
    latest()
    if (!journal.problems.size) {
      db.prepare(
        'UPDATE binding_history SET last_scope_digest = ?, updated_at = ? WHERE binding_id = ?',
      ).run(active.scopeDigest, now(), binding.id)
    }
    complete(
      db,
      binding.id,
      journal.problems,
      enabled && (binding.git_mode !== 'full' || override || !repo)
        ? 'applied'
        : 'degraded',
    )
  })
}

function reconcile(db: DB): void {
  const snap = snapshot()
  const machine = machineSnapshot(loadMachine())
  const version = revisions(db)
  const latest = () => {
    if (
      snapshot().hash !== snap.hash ||
      JSON.stringify(revisions(db)) !== JSON.stringify(version)
    ) {
      throw new TargetChanged('Projection changed during publication')
    }
  }
  const ready = (loc: Location) => () => {
    latest()
    requireLocation(loc)
  }
  transaction(db, () => {
    latest()
    identities(db, snap)
  })
  const active = new Map<string, Active>()
  const unavailable = new Map<
    string,
    { binding: Binding; projectId: string; root: string; scopeDigest: string }
  >()
  const groupDigests = new Map(snap.config.groups.map((group) => {
    const { id, name, slug, description, templates } = group
    const members = groupMembers(snap.config, id).map((member) => [
      member.id, member.name, member.description, member.repo_identity ?? '',
      member.bindings.map(({ path }) => path).sort(),
    ])
    return [id, hash(JSON.stringify([id, name, slug, description, templates, members]))]
  }))
  for (const project of snap.config.projects) {
    const ctx: Context = { snap, project }
    const groups = attachedGroups(ctx)
    const templates = referencedTemplates(ctx)
    const scopeDigest = hash(JSON.stringify([
      project.id, groups.map(({ id }) => groupDigests.get(id)),
      templates.map(({ id }) => id), snap.config.scopes.allow_global_read, linkedSources(ctx),
    ]))
    for (const binding of project.bindings) {
      let root = resolve(binding.path)
      try {
        root = realpathSync(binding.path)
        if (!projectionDirectory(binding.projection_dir) || !checkRoot(root))
          throw new FileConflict(`Unsafe projection binding ${binding.path}`)
        const repo = repoAt(root)
        const location = {
          binding_id: binding.id,
          project_id: project.id,
          canonical_root_path: root,
          projection_dir: binding.projection_dir,
          git_common_dir: repo?.common ?? null,
        }
        const bindingConfig = hash(
          JSON.stringify([
            root,
            binding.projection_dir,
            binding.git_mode,
            project.name,
            project.templates,
            templates,
            snap.config.scopes.allow_global_read ? snap.config.scopes.templates : [],
            machine,
            snap.config.projection,
          ]),
        )
        const fingerprint = hash(
          JSON.stringify([
            binding.id,
            project.id,
            ...version,
            bindingConfig,
            scopeDigest,
          ]),
        )
        active.set(binding.id, {
          binding,
          ctx,
          location,
          repo,
          scopeDigest,
          machine,
          fingerprint,
        })
      } catch (error) {
        if (
          !(error instanceof FileConflict) &&
          !errno(error, 'ENOENT', 'EACCES', 'ENOTDIR', 'EPERM', 'ESTALE')
        )
          throw error
        unavailable.set(binding.id, { binding, projectId: project.id, root, scopeDigest })
        warn(`Could not verify binding ${binding.path}: ${String(error)}`)
      }
    }
  }
  const histories = db
    .prepare('SELECT * FROM binding_history ORDER BY binding_id')
    .all() as unknown as History[]
  const journals = new Map<string, Journal>()
  const cleanups: History[] = []
  const deferPublication = (bindingId: string, message: string) => {
    db.prepare(
      "UPDATE projection_state SET status = 'pending', last_error = ?, updated_at = ? WHERE binding_id = ?",
    ).run(message, now(), bindingId)
  }
  const deferCleanup = (history: History, error: BindingUnavailable) => {
    const message = `Cleanup pending for ${history.canonical_root_path}: ${error.message}`
    deferPublication(history.binding_id, message)
    warn(message)
  }
  for (const history of histories) {
    const current = active.get(history.binding_id)
    const declared = unavailable.get(history.binding_id)
    const changed =
      declared &&
      (declared.binding.git_mode === 'mcp-only' ||
        declared.projectId !== history.project_id ||
        declared.binding.projection_dir !== history.projection_dir ||
        declared.root !== history.canonical_root_path)
    const clean = current
      ? !sameLocation(current.location, history) ||
        current.binding.git_mode === 'mcp-only' ||
        history.cleanup_status === 'pending_cleanup' ||
        history.cleanup_status === 'conflict'
      : !declared ||
        changed ||
        history.cleanup_status === 'pending_cleanup' ||
        history.cleanup_status === 'conflict'
    if (clean && history.cleanup_status === 'cleaned') continue
    if (!clean && !current) {
      if (declared && history.last_scope_digest !== declared.scopeDigest)
        deferPublication(history.binding_id, `Projection cleanup pending for unavailable directory ${declared.root}`)
      continue
    }
    const target = clean
      ? hash(
          JSON.stringify([
            'cleanup',
            history.binding_id,
            history.canonical_root_path,
            history.projection_dir,
            history.git_common_dir,
            snap.hash,
            version,
            machine.hash,
          ]),
        )
      : current!.fingerprint
    if (clean) pendingCleanup(db, history, target, snap, latest)
    try {
      const verify = ready(history)
      verify()
      const journal = new Journal(db, history, target, verify)
      journal.recover()
      journals.set(history.binding_id, journal)
      if (clean) cleanups.push(history)
    } catch (error) {
      if (!(error instanceof BindingUnavailable)) throw error
      active.delete(history.binding_id)
      if (clean) deferCleanup(history, error)
      else {
        deferPublication(history.binding_id, error.message)
        warn(error.message)
      }
    }
  }
  for (const history of cleanups) {
    const journal = journals.get(history.binding_id)!
    try {
      const verify = ready(history)
      const cleanupInstructions = () => {
        // A replacement at the same root owns the current instruction block.
        if (snap.config.projects.some(({ bindings }) => bindings.some((binding) =>
          binding.id === history.binding_id || (binding.path === history.canonical_root_path &&
            binding.git_mode !== 'mcp-only' && snap.config.integration.instruction_mode === 'project')))) return
        try {
          cleanupProjectAgentsMd(snap, {
            bindingId: history.binding_id, projectId: history.project_id,
            rootPath: history.canonical_root_path, directory: history.projection_dir,
          }, history.git_common_dir, verify, warn)
        } catch (error) {
          if (error instanceof TargetChanged || error instanceof BindingUnavailable) throw error
          journal.problems.add(
            `Could not remove GhostMem instructions at ${history.canonical_root_path}: ${String(error)}`,
          )
        }
      }
      if (!cleanup(db, history, journal, verify, cleanupInstructions))
        active.delete(history.binding_id)
    } catch (error) {
      if (!(error instanceof BindingUnavailable)) throw error
      active.delete(history.binding_id)
      deferCleanup(history, error)
    }
    for (const problem of journal.problems) warn(problem)
    journals.delete(history.binding_id)
  }
  const all = [...active.values()]
  for (const item of all) {
    const { binding, location, fingerprint } = item
    latest()
    transaction(db, () => {
      remember(db, item)
      desired(db, location, fingerprint, snap.hash)
    })
    const verify = ready(location)
    const journal =
      journals.get(binding.id) ?? new Journal(db, location, fingerprint, verify)
    if (binding.git_mode === 'mcp-only') {
      transaction(db, () => {
        latest()
        complete(db, binding.id, journal.problems, 'applied')
      })
      continue
    }
    try {
      fault('projection-before-publish')
      verify()
      publish(db, item, all, journal, verify)
    } catch (error) {
      if (!(error instanceof BindingUnavailable)) throw error
      deferPublication(binding.id, error.message)
      warn(error.message)
    }
    for (const problem of journal.problems) warn(problem)
  }
  latest()
  reconcileProjectAgentsMd(db, snap, machine, warn)
}

export function sync(db: DB): void {
  coordinated(() => {
    recoverPendingImport(db)
    for (let attempt = 0; ; attempt++) {
      try {
        reconcile(db)
        return
      } catch (error) {
        if (!(error instanceof TargetChanged) || attempt >= 4) throw error
      }
    }
  })
}
