import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'

const cli = resolve('dist/cli.js')

test('a fresh workspace initializes the current schema and rejects unsupported schema versions', () => {
  const root = mkdtempSync(join(tmpdir(), 'ghostmem-schema-'))
  const state = join(root, 'state')
  const run = (command: string) => spawnSync(process.execPath, [cli, command], {
    cwd: root, env: { ...process.env, HOME: root, GHOSTMEM_HOME: state }, encoding: 'utf8',
  })
  try {
    expect(run('doctor').status).toBe(0)
    const db = new DatabaseSync(join(state, 'memory.db'))
    try {
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
      expect(db.prepare('SELECT key FROM meta ORDER BY key').all()).toEqual([{ key: 'memory_revision' }, { key: 'renderer_version' }])
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='idx_jobs_poll'").get()).toBeUndefined()
      const insert = db.prepare(`INSERT INTO memories(id,scope_type,scope_id,tier,category,title,content,content_hash,fingerprint,search_text,created_at,updated_at)
        VALUES('fixture','project','fixture',?,'ops','Title','Body','hash','fingerprint','text','now','now')`)
      expect(() => insert.run('core')).toThrow('CHECK constraint failed')
      expect(insert.run('episodic').changes).toBe(1)
      expect(() => db.exec("UPDATE memories SET memory_kind='session_summary'")).toThrow('CHECK constraint failed')
      expect(db.prepare("SELECT value FROM meta WHERE key='renderer_version'").get()?.value).toBe('1')
      for (const version of [4, 5, 0]) {
        db.exec('PRAGMA user_version=' + version)
        expect(run('doctor').stderr).toContain('unsupported memory schema')
        expect(run('inject').stdout).toBe('')
        expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(version)
      }
      db.exec('PRAGMA user_version=1')
      for (const value of ['0', '17', '01', 'invalid']) {
        db.prepare("UPDATE meta SET value=? WHERE key='renderer_version'").run(value)
        expect(run('doctor').stderr).toContain('Unsupported renderer version')
        expect(run('inject').stdout).toBe('')
      }
      db.exec("DELETE FROM meta WHERE key='renderer_version'")
      expect(run('doctor').stderr).toContain('Unsupported renderer version')
      expect(run('inject').stdout).toBe('')
    } finally { db.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
