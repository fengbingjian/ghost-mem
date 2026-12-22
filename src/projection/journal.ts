import * as fs from 'node:fs'
import { dirname } from 'node:path'
import { transaction, type DB } from '../db.js'
import { fault, hash, now, uuid } from '../util.js'
import {
  checkedPath,
  ensureParents,
  errno,
  FileConflict,
  prune,
  readFile,
} from './files.js'
import { excludePath, overrideNames } from './git.js'

export interface Location {
  binding_id: string
  project_id: string
  canonical_root_path: string
  projection_dir: string
  git_common_dir: string | null
}

interface Operation {
  op_id: string
  target_fingerprint: string
  rel_path: string
  action: 'create' | 'replace' | 'delete'
  previous_hash: string | null
  expected_hash: string | null
}

interface Destination {
  root: string
  rel: string
  kind: 'projection' | 'manifest' | 'ignore_override' | 'exclude'
  rules?: string[]
}

export const excludeKey = (rules: string[]): string =>
  `:exclude:${JSON.stringify(rules)}`

export function managedFiles(db: DB, bindingId: string): Map<string, string> {
  const rows = db
    .prepare(
      'SELECT rel_path, sha256 FROM managed_files WHERE binding_id = ? ORDER BY rel_path',
    )
    .all(bindingId)
  return new Map(rows.map((row) => [String(row.rel_path), String(row.sha256)]))
}

export function excludes(db: DB, common: string): Map<string, string[]> {
  const rows = db
    .prepare(
      'SELECT binding_id, rules_json FROM managed_git_excludes WHERE common_git_dir = ?',
    )
    .all(common)
  return new Map(
    rows.map((row) => [
      String(row.binding_id),
      JSON.parse(String(row.rules_json)) as string[],
    ]),
  )
}

function sameHashes(
  op: Operation,
  key: string,
  previous: string | null,
  expected: string | null,
): boolean {
  return (
    op.rel_path === key &&
    op.previous_hash === previous &&
    op.expected_hash === expected
  )
}

export class Journal {
  readonly problems = new Set<string>()

  constructor(
    private db: DB,
    private location: Location,
    private target: string,
    private latest: () => void,
  ) {}

  private pending(): Operation[] {
    return this.db
      .prepare(
        `SELECT * FROM projection_operations
      WHERE binding_id = ? AND state IN ('prepared', 'applied') ORDER BY created_at, op_id`,
      )
      .all(this.location.binding_id) as unknown as Operation[]
  }

  private destination(key: string): Destination {
    const {
      canonical_root_path: root,
      projection_dir: dir,
      git_common_dir: common,
    } = this.location
    if (key.startsWith(':exclude:') && common) {
      return {
        root: common,
        rel: excludePath,
        kind: 'exclude',
        rules: JSON.parse(key.slice(':exclude:'.length)) as string[],
      }
    }
    if (overrideNames.some((name) => key === name))
      return { root, rel: key, kind: 'ignore_override' }
    if (!key.startsWith(`${dir}/`))
      throw new FileConflict(`Unsafe recorded projection path ${key}`)
    return {
      root,
      rel: key,
      kind: key === `${dir}/.manifest.json` ? 'manifest' : 'projection',
    }
  }

  private temp(op: Operation, dest: Destination): string {
    const parent = dirname(dest.rel)
    const name = `.ghostmem-tmp-${op.op_id}`
    return parent === '.' ? name : `${parent}/${name}`
  }

  private state(
    op: Operation,
    state: 'applied' | 'committed' | 'conflict',
  ): void {
    this.db
      .prepare(
        'UPDATE projection_operations SET state = ?, updated_at = ? WHERE op_id = ?',
      )
      .run(state, now(), op.op_id)
  }

  private removeTemp(op: Operation, dest: Destination): void {
    if (op.expected_hash === null) return
    const temp = this.temp(op, dest)
    const file = readFile(dest.root, temp)
    if (!file) return
    if (file.hash !== op.expected_hash)
      throw new FileConflict(
        `Preserving unexpected staging file ${checkedPath(dest.root, temp)}`,
      )
    try {
      fs.unlinkSync(checkedPath(dest.root, temp))
    } catch (error) {
      if (!errno(error, 'ENOENT')) throw error
    }
  }

  private finalize(op: Operation, dest: Destination): void {
    const id = this.location.binding_id
    transaction(this.db, () => {
      if (dest.kind === 'exclude') {
        if (dest.rules?.length) {
          this.db
            .prepare(
              `INSERT INTO managed_git_excludes (common_git_dir, binding_id, rules_json, updated_at)
            VALUES (?, ?, ?, ?) ON CONFLICT(common_git_dir, binding_id) DO UPDATE SET
            rules_json = excluded.rules_json, updated_at = excluded.updated_at`,
            )
            .run(dest.root, id, JSON.stringify(dest.rules), now())
        } else {
          this.db
            .prepare(
              'DELETE FROM managed_git_excludes WHERE common_git_dir = ? AND binding_id = ?',
            )
            .run(dest.root, id)
        }
      } else if (op.expected_hash === null) {
        this.db
          .prepare(
            'DELETE FROM managed_files WHERE binding_id = ? AND rel_path = ?',
          )
          .run(id, op.rel_path)
      } else {
        this.db
          .prepare(
            `INSERT INTO managed_files (binding_id, rel_path, file_kind, sha256, updated_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(binding_id, rel_path) DO UPDATE SET
          sha256 = excluded.sha256, file_kind = excluded.file_kind, updated_at = excluded.updated_at`,
          )
          .run(id, op.rel_path, dest.kind, op.expected_hash, now())
      }
      this.state(op, 'committed')
    })
  }

  private finish(op: Operation, dest: Destination): void {
    this.latest()
    this.removeTemp(op, dest)
    if (op.action === 'delete' && dest.kind !== 'exclude')
      prune(dest.root, dest.rel, this.location.projection_dir)
    this.finalize(op, dest)
  }

  private conflict(
    op: Operation,
    error: FileConflict,
    dest?: Destination,
  ): void {
    this.latest()
    if (dest) {
      try {
        this.removeTemp(op, dest)
      } catch (tempError) {
        if (!(tempError instanceof FileConflict)) throw tempError
        this.problems.add(tempError.message)
      }
    }
    this.state(op, 'conflict')
    this.problems.add(error.message)
  }

  private changed(dest: Destination): FileConflict {
    return new FileConflict(
      `Preserving modified or unmanaged file ${checkedPath(dest.root, dest.rel)}`,
    )
  }

  recover(): void {
    for (const op of this.pending()) {
      this.latest()
      let dest: Destination | undefined
      try {
        dest = this.destination(op.rel_path)
        const actual = readFile(dest.root, dest.rel)?.hash ?? null
        if (actual === op.expected_hash) this.finish(op, dest)
        else if (actual !== op.previous_hash) throw this.changed(dest)
        else if (op.target_fingerprint !== this.target) this.cancel(op, dest)
      } catch (error) {
        if (!(error instanceof FileConflict)) throw error
        this.conflict(op, error, dest)
      }
    }
  }

  private cancel(op: Operation, dest: Destination): void {
    this.latest()
    this.removeTemp(op, dest)
    this.state(op, 'committed')
  }

  discardRemaining(): void {
    for (const op of this.pending()) {
      try {
        this.cancel(op, this.destination(op.rel_path))
      } catch (error) {
        if (!(error instanceof FileConflict)) throw error
        this.conflict(op, error)
      }
    }
  }

  stagingFiles(): Set<string> {
    return new Set(
      this.pending().flatMap((op) => {
        const dest = this.destination(op.rel_path)
        if (dest.kind === 'exclude' || op.expected_hash === null) return []
        const temp = this.temp(op, dest)
        return readFile(dest.root, temp)?.hash === op.expected_hash
          ? [temp]
          : []
      }),
    )
  }

  // Persist the exact ownership transition even when another worktree supplies an identical exclude rule.
  apply(
    key: string,
    previous: string | null,
    data: Buffer | undefined,
    mode = 0o444,
    verify?: () => void,
  ): boolean {
    const dest = this.destination(key)
    const expected = data === undefined ? null : hash(data)
    if (previous === expected && dest.kind !== 'exclude') return true
    const pending = this.pending().find(
      (op) =>
        op.target_fingerprint === this.target &&
        sameHashes(op, key, previous, expected),
    )
    const op: Operation = pending ?? {
      op_id: uuid(),
      target_fingerprint: this.target,
      rel_path: key,
      action:
        data === undefined
          ? 'delete'
          : previous === null
            ? 'create'
            : 'replace',
      previous_hash: previous,
      expected_hash: expected,
    }
    try {
      this.latest()
      if (!pending) {
        this.db
          .prepare(
            `INSERT INTO projection_operations
          (op_id, binding_id, target_fingerprint, rel_path, action, previous_hash, expected_hash, state, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?)`,
          )
          .run(
            op.op_id,
            this.location.binding_id,
            this.target,
            key,
            op.action,
            previous,
            expected,
            now(),
            now(),
          )
      }
      fault('projection-after-prepare')
      verify?.()
      if (data && previous !== expected) {
        ensureParents(dest.root, dest.rel, this.latest, () =>
          fault('projection-after-dir-create'),
        )
      }
      transaction(this.db, () => {
        const actual = readFile(dest.root, dest.rel)?.hash ?? null
        if (actual !== previous && !(op.action === 'delete' && actual === null))
          throw this.changed(dest)
        this.latest()
        if (data && previous !== expected) this.write(op, dest, data, mode)
        if (!data && actual !== null) {
          try {
            fs.unlinkSync(checkedPath(dest.root, dest.rel))
          } catch (error) {
            if (!errno(error, 'ENOENT')) throw error
          }
        }
        this.state(op, 'applied')
      })
      if (dest.kind === 'exclude' || dest.kind === 'manifest')
        fault(`projection-after-${dest.kind}`)
      if (dest.kind === 'ignore_override') fault('projection-after-override')
      fault(`projection-after-${op.action}`)
      fault('projection-before-managed-files-commit')
      this.finish(op, dest)
      return true
    } catch (error) {
      if (!(error instanceof FileConflict)) throw error
      this.conflict(op, error, dest)
      return false
    }
  }

  private write(
    op: Operation,
    dest: Destination,
    data: Buffer,
    mode: number,
  ): void {
    const relTemp = this.temp(op, dest)
    const temp = checkedPath(dest.root, relTemp)
    // A surviving staging file can be reused only when it matches the persisted intent.
    const staged = readFile(dest.root, relTemp)
    if (!staged) {
      try {
        fs.writeFileSync(temp, data, { flag: 'wx', mode })
      } catch (error) {
        if (errno(error, 'EEXIST'))
          throw new FileConflict(`Preserving unexpected staging file ${temp}`)
        throw error
      }
      fs.chmodSync(temp, mode)
    } else if (staged.hash !== op.expected_hash || staged.mode !== mode) {
      throw new FileConflict(`Preserving unexpected staging file ${temp}`)
    }
    if (op.action === 'create') fault('projection-before-create-link')
    this.latest()
    const target = checkedPath(dest.root, dest.rel)
    if (op.action === 'create') {
      try {
        fs.linkSync(temp, target)
      } catch (error) {
        if (errno(error, 'EEXIST')) throw this.changed(dest)
        throw error
      }
    } else {
      if (readFile(dest.root, dest.rel)?.hash !== op.previous_hash)
        throw this.changed(dest)
      fs.renameSync(temp, target)
    }
  }
}
