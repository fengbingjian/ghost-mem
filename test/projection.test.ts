import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { parse, stringify } from 'yaml'
import { afterEach, expect, test } from 'vitest'

const cli = resolve('dist/cli.js')
const fixtures: Fixture[] = []
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

type Options = { GHOSTMEM_FAULT?: string; GHOSTMEM_PAUSE?: string }

class Fixture {
  readonly root = realpathSync(
    mkdtempSync(join(tmpdir(), 'ghostmem-projection-')),
  )
  readonly home = join(this.root, 'home')
  readonly store = join(this.root, 'store')
  readonly repo = join(this.root, 'project')
  readonly env = {
    ...process.env,
    HOME: this.home,
    GHOSTMEM_HOME: this.store,
    NODE_ENV: 'test',
  }
  readonly children = new Set<ReturnType<typeof spawn>>()

  constructor(gitRepo = false) {
    mkdirSync(this.home)
    mkdirSync(this.store)
    writeFileSync(join(this.store, 'config.yaml'), 'projection:\n  inline_doc_max_entries: 0\n')
    mkdirSync(this.repo)
    if (gitRepo) this.git(this.repo, 'init', '-b', 'main')
    fixtures.push(this)
  }

  git(cwd: string, ...args: string[]): string {
    const result = spawnSync('git', ['-C', cwd, ...args], {
      env: this.env,
      encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }

  worktree(): string {
    const tree = this.git(this.repo, 'write-tree').trim()
    const head = this.git(this.repo, '-c', 'user.name=Projection Test', '-c', 'user.email=projection@example.test',
      'commit-tree', tree, '-m', 'Initial commit').trim()
    this.git(this.repo, 'update-ref', 'refs/heads/main', head)
    const other = join(this.root, 'other')
    this.git(this.repo, 'worktree', 'add', '-b', 'other', other)
    return other
  }

  run(...args: string[]): string {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: this.env,
      cwd: this.repo,
      encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }

  start(options: Options, ...args: string[]) {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: this.repo,
      env: { ...this.env, ...options },
    })
    this.children.add(child)
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (data) => {
      stderr += data
    })
    child.stdout.resume()
    const exit = new Promise<{
      code: number | null
      signal: NodeJS.Signals | null
      stderr: string
    }>((done, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => {
        this.children.delete(child)
        done({ code, signal, stderr })
      })
    })
    return { child, exit }
  }

  async killed(point: string, ...args: string[]) {
    const result = await this.start({ GHOSTMEM_FAULT: point }, ...args).exit
    expect(result.signal, result.stderr).toBe('SIGKILL')
  }

  db<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(this.store, 'memory.db'))
    try {
      db.exec('PRAGMA busy_timeout=1000')
      return fn(db)
    } finally {
      db.close()
    }
  }

  state() {
    return this.db((db) => db.prepare('SELECT * FROM projection_state').get()!)
  }

  operations() {
    return this.db((db) =>
      db
        .prepare(
          'SELECT * FROM projection_operations ORDER BY created_at, op_id',
        )
        .all(),
    )
  }

  memoryPath(title: string): string {
    return this.db((db) => {
      const row = db
        .prepare('SELECT scope_type FROM memories WHERE title = ?')
        .get(title)!
      return `.memory/${row.scope_type === 'group' ? 'groups/shared' : 'project'}/topics/projection-operations.md`
    })
  }

  verifyManaged() {
    const files = this.db((db) =>
      db.prepare('SELECT rel_path, sha256 FROM managed_files').all(),
    )
    for (const row of files) {
      const file = join(this.repo, String(row.rel_path))
      expect(sha(readFileSync(file))).toBe(row.sha256)
      expect(statSync(file).mode & 0o777).toBe(0o444)
    }
    expect(
      this.operations().filter(
        (row) => row.state === 'prepared' || row.state === 'applied',
      ),
    ).toEqual([])
    const state = this.state()
    expect(state.applied_fingerprint).toBe(state.desired_fingerprint)
    expect(state.applied_revision).toBe(state.desired_revision)
  }

  editConfig(edit: (config: ReturnType<typeof parse>) => void) {
    const file = join(this.store, 'config.yaml')
    const config = parse(readFileSync(file, 'utf8'))
    edit(config)
    writeFileSync(file, stringify(config))
  }

  async pause(point: string) {
    await until(() => existsSync(join(this.store, `${point}.paused`)))
    return () => writeFileSync(join(this.store, `${point}.resume`), '')
  }
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error('Timed out waiting for the projection checkpoint')
    await delay(10)
  }
}

const add = (title: string, content = title) => [
  'add',
  '--title',
  title,
  '--content',
  content,
  '--topic',
  'Projection Operations',
]

function shared(fixture: Fixture) {
  fixture.run('group', 'create', 'shared')
  fixture.run('group', 'add', 'shared', '--project', 'project')
}

function status(fixture: Fixture, cwd = fixture.repo): string {
  return fixture.git(cwd, 'status', '--porcelain=v1', '-uall')
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    for (const child of fixture.children) child.kill('SIGKILL')
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('A07 concurrent publishers converge from memory revision 10 to revision 11', async () => {
  const fixture = new Fixture()
  fixture.run('link', '--project', 'project', '--mode', 'projection-only')
  fixture.db((db) =>
    db.exec("UPDATE meta SET value = '9' WHERE key = 'memory_revision'"),
  )
  const point = 'projection-before-publish'
  const first = fixture.start({ GHOSTMEM_PAUSE: point }, ...add('Revision ten'))
  const resume = await fixture.pause(point)
  const stateAtTen = fixture.state()
  expect(stateAtTen.applied_fingerprint).not.toBe(
    stateAtTen.desired_fingerprint,
  )
  const second = fixture.start({}, ...add('Revision eleven'))
  await until(() =>
    fixture.db(
      (db) =>
        Number(
          db
            .prepare("SELECT value FROM meta WHERE key = 'memory_revision'")
            .get()!.value,
        ) === 11,
    ),
  )
  expect(first.child.pid).not.toBe(second.child.pid)
  expect(
    existsSync(join(fixture.repo, fixture.memoryPath('Revision ten'))),
  ).toBe(false)
  resume()
  for (const result of await Promise.all([first.exit, second.exit]))
    expect(result.code, result.stderr).toBe(0)
  expect(fixture.state().desired_fingerprint).not.toBe(
    stateAtTen.desired_fingerprint,
  )
  const aggregate = readFileSync(
    join(fixture.repo, fixture.memoryPath('Revision ten')),
    'utf8',
  )
  expect(aggregate).toContain('Revision ten')
  expect(aggregate).toContain('Revision eleven')
  const index = readFileSync(join(fixture.repo, '.memory/index.md'), 'utf8')
  expect(index).toContain('project/topics/projection-operations.md')
  expect(
    fixture
      .operations()
      .filter((op) => op.target_fingerprint === stateAtTen.desired_fingerprint),
  ).toEqual([])
  fixture.verifyManaged()
})

test('A08 a killed publisher leaves a durable intent and sync repairs the index and manifest', async () => {
  const fixture = new Fixture()
  fixture.run('link', '--project', 'project', '--mode', 'projection-only')
  await fixture.killed(
    'projection-after-create',
    ...add('Crash note', 'Recovered body'),
  )
  const path = fixture.memoryPath('Crash note')
  expect(fixture.state().applied_fingerprint).not.toBe(
    fixture.state().desired_fingerprint,
  )
  expect(fixture.operations()).toContainEqual(
    expect.objectContaining({ rel_path: path, state: 'applied' }),
  )
  expect(
    fixture.db((db) =>
      db
        .prepare('SELECT sha256 FROM managed_files WHERE rel_path = ?')
        .get(path),
    ),
  ).toBeUndefined()
  fixture.run('sync')
  expect(readFileSync(join(fixture.repo, path), 'utf8')).toContain(
    'Recovered body',
  )
  expect(
    readFileSync(join(fixture.repo, path), 'utf8'),
  ).toContain('Crash note')
  expect(
    readFileSync(join(fixture.repo, '.memory/index.md'), 'utf8'),
  ).toContain('project/topics/projection-operations.md')
  expect(
    JSON.parse(
      readFileSync(join(fixture.repo, '.memory/.manifest.json'), 'utf8'),
    ).files[path],
  ).toBe(sha(readFileSync(join(fixture.repo, path))))
  fixture.verifyManaged()
})

test.each(['tracked', 'untracked'])(
  'A09 preserves a %s .ignore and uses .rgignore',
  (kind) => {
    const fixture = new Fixture(true)
    const path = join(fixture.repo, '.ignore')
    writeFileSync(path, 'user-owned\n')
    if (kind === 'tracked') fixture.git(fixture.repo, 'add', '.ignore')
    const before = status(fixture)
    fixture.run('link', '--project', 'project')
    expect(readFileSync(path, 'utf8')).toBe('user-owned\n')
    expect(readFileSync(join(fixture.repo, '.rgignore'), 'utf8')).toContain(
      '!/.memory/',
    )
    expect(status(fixture)).toBe(before)
    const exclude = readFileSync(
      join(fixture.repo, '.git/info/exclude'),
      'utf8',
    )
    expect(exclude.split('\n')).not.toContain('/.ignore')
    expect(exclude.split('\n')).toContain('/.rgignore')
  },
)

test('A10 unlinking one linked worktree preserves the shared rules and remaining worktree', () => {
  const fixture = new Fixture(true)
  const other = fixture.worktree()
  fixture.run('link', '--project', 'project')
  expect(existsSync(join(other, '.memory'))).toBe(false)
  fixture.run('link', other, '--project', 'project')
  fixture.run(...add('Shared project note'))
  const path = fixture.memoryPath('Shared project note')
  expect(readFileSync(join(other, path), 'utf8')).toContain(
    'Shared project note',
  )
  fixture.run('unlink', fixture.repo)
  expect(existsSync(join(fixture.repo, '.memory'))).toBe(false)
  expect(existsSync(join(fixture.repo, '.ignore'))).toBe(false)
  expect(readFileSync(join(other, path), 'utf8')).toContain(
    'Shared project note',
  )
  expect(status(fixture, other)).toBe('')
  const exclude = join(fixture.repo, '.git/info/exclude')
  expect(readFileSync(exclude, 'utf8').split('\n')).toContain('/.memory/')
  expect(
    fixture.db(
      (db) =>
        db.prepare('SELECT COUNT(*) AS count FROM managed_git_excludes').get()!
          .count,
    ),
  ).toBe(1)
  fixture.run('unlink', other)
  expect(readFileSync(exclude, 'utf8')).not.toContain('# ghostmem:start')
  expect(existsSync(join(other, '.memory'))).toBe(false)
})

test('A12 refuses symlinks and forged manifests and preserves modified and unmanaged files on unlink', () => {
  const fixture = new Fixture(true)
  const outside = join(fixture.root, 'outside')
  const memory = join(fixture.repo, '.memory')
  mkdirSync(outside)
  const outsideFile = join(outside, 'outside.md')
  writeFileSync(outsideFile, 'outside')
  symlinkSync(outside, memory, 'dir')
  fixture.run('link', '--project', 'project', '--mode', 'projection-only')
  expect(existsSync(join(outside, 'index.md'))).toBe(false)
  expect(readFileSync(outsideFile, 'utf8')).toBe('outside')
  unlinkSync(memory)
  mkdirSync(memory)
  const manifest = join(memory, '.manifest.json')
  const forged = JSON.stringify({
    files: {
      [outsideFile]: sha(Buffer.from('outside')),
      '.memory/user.md': sha(Buffer.from('mine')),
    },
  })
  writeFileSync(manifest, forged)
  const user = join(memory, 'user.md')
  writeFileSync(user, 'mine')
  fixture.run('sync')
  expect(existsSync(join(memory, 'index.md'))).toBe(false)
  expect(readFileSync(manifest, 'utf8')).toBe(forged)
  rmSync(memory, { recursive: true })
  fixture.run(...add('Managed memory'))
  const managed = join(fixture.repo, fixture.memoryPath('Managed memory'))
  chmodSync(managed, 0o644)
  writeFileSync(managed, 'user edit')
  writeFileSync(user, 'mine')
  rmSync(manifest)
  symlinkSync(outsideFile, manifest)
  fixture.run('unlink')
  expect(readFileSync(managed, 'utf8')).toBe('user edit')
  expect(readFileSync(user, 'utf8')).toBe('mine')
  expect(readFileSync(manifest, 'utf8')).toBe('outside')
  expect(readFileSync(outsideFile, 'utf8')).toBe('outside')
  expect(existsSync(join(memory, 'index.md'))).toBe(false)
})

test.each([
  'dir-create',
  'create',
  'replace',
  'manifest',
  'before-managed-files-commit',
])('A23 repairs a crash at %s', async (phase) => {
  const fixture = new Fixture()
  fixture.run('link', '--project', 'project', '--mode', 'projection-only')
  const checkpoint = phase.startsWith('before-')
    ? `projection-${phase}`
    : `projection-after-${phase}`
  await fixture.killed(checkpoint, ...add('Crash phase'))
  expect(
    fixture
      .operations()
      .some((row) => row.state === 'prepared' || row.state === 'applied'),
  ).toBe(true)
  fixture.run('sync')
  expect(
    readFileSync(join(fixture.repo, fixture.memoryPath('Crash phase')), 'utf8'),
  ).toContain('Crash phase')
  fixture.verifyManaged()
})

test.each(['exclude', 'override'])(
  'A23 recovers the shared Git exclude and override after a crash at %s',
  async (phase) => {
    const fixture = new Fixture(true)
    await fixture.killed(
      `projection-after-${phase}`,
      'link',
      '--project',
      'project',
    )
    expect(fixture.operations()).toContainEqual(
      expect.objectContaining({
        state: 'applied',
        rel_path:
          phase === 'exclude' ? expect.stringMatching(/^:exclude:/) : '.ignore',
      }),
    )
    fixture.run('sync')
    expect(status(fixture)).toBe('')
    expect(readFileSync(join(fixture.repo, '.ignore'), 'utf8')).toContain(
      '!/.memory/',
    )
    fixture.verifyManaged()
    fixture.run('unlink')
    expect(existsSync(join(fixture.repo, '.ignore'))).toBe(false)
    expect(
      readFileSync(join(fixture.repo, '.git/info/exclude'), 'utf8'),
    ).not.toContain('# ghostmem:start')
  },
)

test('A23 exclusive create preserves a user file inserted just before the link', async () => {
  const fixture = new Fixture()
  fixture.run('link', '--project', 'project', '--mode', 'projection-only')
  const point = 'projection-before-create-link'
  const publisher = fixture.start(
    { GHOSTMEM_PAUSE: point },
    ...add('Creation race'),
  )
  const resume = await fixture.pause(point)
  const relative = fixture.memoryPath('Creation race')
  const path = join(fixture.repo, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'user won the race')
  resume()
  const result = await publisher.exit
  expect(result.code, result.stderr).toBe(0)
  fixture.run('sync')
  expect(readFileSync(path, 'utf8')).toBe('user won the race')
  expect(fixture.operations()).toContainEqual(
    expect.objectContaining({ rel_path: relative, state: 'conflict' }),
  )
  expect(
    fixture.db((db) =>
      db
        .prepare('SELECT sha256 FROM managed_files WHERE rel_path = ?')
        .get(relative),
    ),
  ).toBeUndefined()
})

test('A23 recovery after an applied replace preserves subsequent user edits', async () => {
  const fixture = new Fixture()
  fixture.run('link', '--project', 'project', '--mode', 'projection-only')
  await fixture.killed('projection-after-replace', ...add('Changed index'))
  const path = join(fixture.repo, '.memory/index.md')
  chmodSync(path, 0o644)
  writeFileSync(path, 'user edited the replacement')
  fixture.run('sync')
  expect(readFileSync(path, 'utf8')).toBe('user edited the replacement')
  expect(fixture.operations()).toContainEqual(
    expect.objectContaining({
      rel_path: '.memory/index.md',
      state: 'conflict',
    }),
  )
  expect(fixture.state().applied_fingerprint).not.toBe(
    fixture.state().desired_fingerprint,
  )
})

test('A23 a prepared publication of revoked group memory is never replayed', async () => {
  const fixture = new Fixture()
  fixture.run('link', '--project', 'project', '--mode', 'projection-only')
  shared(fixture)
  await fixture.killed(
    'projection-after-prepare',
    ...add('Revoked rule'),
    '--group',
    'shared',
  )
  const path = fixture.memoryPath('Revoked rule')
  expect(fixture.operations()).toContainEqual(
    expect.objectContaining({ rel_path: path, action: 'create', state: 'prepared' }),
  )
  fixture.editConfig((config) => {
    config.projects[0].groups = []
  })
  const result = await fixture.start(
    { GHOSTMEM_FAULT: 'projection-after-create' },
    'sync',
  ).exit
  expect(result.code, result.stderr).toBe(0)
  expect(existsSync(join(fixture.repo, path))).toBe(false)
  expect(existsSync(join(fixture.repo, '.memory/groups/shared'))).toBe(false)
  expect(
    readFileSync(join(fixture.repo, '.memory/index.md'), 'utf8'),
  ).not.toContain('shared')
  expect(
    fixture.operations().filter((row) => row.state === 'prepared'),
  ).toEqual([])
  fixture.verifyManaged()
})

test('A23 preserves pending cleanup history across a crash before a projection directory change', async () => {
  const fixture = new Fixture()
  fixture.run('link', '--project', 'project', '--mode', 'projection-only')
  fixture.run(...add('Retained rule'))
  fixture.editConfig((config) => {
    config.projects[0].bindings[0].projection_dir = '.new-memory'
  })
  await fixture.killed('projection-after-delete', 'sync')
  expect(
    fixture.db((db) =>
      db
        .prepare('SELECT projection_dir, cleanup_status FROM binding_history')
        .get(),
    ),
  ).toEqual({
    projection_dir: '.memory',
    cleanup_status: 'pending_cleanup',
  })
  const deletion = fixture
    .operations()
    .find((row) => row.action === 'delete' && row.state === 'applied')
  expect(deletion).toBeDefined()
  expect(existsSync(join(fixture.repo, String(deletion?.rel_path)))).toBe(false)
  expect(existsSync(join(fixture.repo, '.new-memory'))).toBe(false)
  fixture.run('sync')
  expect(existsSync(join(fixture.repo, '.memory'))).toBe(false)
  expect(
    readFileSync(join(fixture.repo, '.new-memory/project/topics/projection-operations.md'), 'utf8'),
  ).toContain('Retained rule')
  expect(
    readFileSync(join(fixture.repo, '.new-memory/index.md'), 'utf8'),
  ).toContain('project/topics/projection-operations.md')
  expect(fixture.operations()).toContainEqual(
    expect.objectContaining({ op_id: deletion?.op_id, state: 'committed' }),
  )
  fixture.verifyManaged()
})

test.each(['binding root', 'Git common directory'])(
  'A23 B1 defers unlink cleanup while the %s is offline',
  async (missing) => {
    const fixture = new Fixture(true)
    const other = fixture.worktree()
    fixture.run('link', other, '--project', 'project')
    await fixture.killed(
      'projection-after-create',
      ...add('Interrupted worktree note'),
      '--cwd',
      other,
    )
    const path = fixture.memoryPath('Interrupted worktree note')
    const common = join(fixture.repo, '.git')
    const offline = missing === 'binding root' ? other : common
    const moved = join(fixture.root, 'offline')
    const ownership = () =>
      fixture.db((db) => ({
        files: db
          .prepare('SELECT * FROM managed_files ORDER BY rel_path')
          .all(),
        excludes: db.prepare('SELECT * FROM managed_git_excludes').all(),
        pending: db
          .prepare(
            "SELECT * FROM projection_operations WHERE state IN ('prepared', 'applied')",
          )
          .all(),
      }))
    const before = ownership()
    expect(before.files.length).toBeGreaterThan(0)
    expect(before.excludes).toHaveLength(1)
    expect(before.pending).toContainEqual(
      expect.objectContaining({ rel_path: path, state: 'applied' }),
    )
    const excludeBefore = readFileSync(join(common, 'info/exclude'))

    renameSync(offline, moved)
    fixture.run('unlink', other)
    fixture.run('sync')
    expect(
      fixture.db(
        (db) =>
          db.prepare('SELECT cleanup_status FROM binding_history').get()!
            .cleanup_status,
      ),
    ).toBe('pending_cleanup')
    expect(ownership()).toEqual(before)
    expect(
      readFileSync(
        join(missing === 'binding root' ? moved : other, path),
        'utf8',
      ),
    ).toContain('Interrupted worktree note')
    expect(
      readFileSync(
        join(
          missing === 'Git common directory' ? moved : common,
          'info/exclude',
        ),
      ),
    ).toEqual(excludeBefore)

    renameSync(moved, offline)
    fixture.run('sync')
    expect(
      fixture.db(
        (db) =>
          db.prepare('SELECT cleanup_status FROM binding_history').get()!
            .cleanup_status,
      ),
    ).toBe('cleaned')
    expect(ownership()).toEqual({ files: [], excludes: [], pending: [] })
    expect(fixture.operations()).toContainEqual(
      expect.objectContaining({
        rel_path: path,
        action: 'delete',
        state: 'committed',
      }),
    )
    expect(existsSync(join(other, '.memory'))).toBe(false)
    expect(existsSync(join(other, '.ignore'))).toBe(false)
    expect(readFileSync(join(common, 'info/exclude'), 'utf8')).not.toContain(
      '# ghostmem:start',
    )
  },
)

test.each(['.ignore', '.memory/user.md'])(
  'A24 preserves an unbound worktree user path %s in Git status',
  (path) => {
    const fixture = new Fixture(true)
    const other = fixture.worktree()
    const userPath = join(other, path)
    mkdirSync(dirname(userPath), { recursive: true })
    writeFileSync(userPath, 'user-owned')
    const before = status(fixture, other)
    fixture.run('link', '--project', 'project')
    expect(status(fixture, other)).toBe(before)
    expect(readFileSync(userPath, 'utf8')).toBe('user-owned')
    expect(existsSync(join(fixture.repo, '.ignore'))).toBe(false)
    if (path === '.ignore')
      expect(existsSync(join(fixture.repo, '.rgignore'))).toBe(true)
    else expect(existsSync(join(fixture.repo, '.memory'))).toBe(false)
  },
)
