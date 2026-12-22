import type { Context } from '../access.js'
import type { DB } from '../db.js'
import { hash } from '../util.js'

interface CoreMemory {
  id: string
  title: string
  content: string
  scope_type: 'project' | 'group'
  scope_id: string
}

export function attachedGroups({ snap, project }: Context) {
  return snap.config.groups
    .filter((group) => project.groups.includes(group.id))
    .sort((left, right) => left.id.localeCompare(right.id))
}

function filesFor(db: DB, ctx: Context) {
  const groups = attachedGroups(ctx)
  const rows = db
    .prepare(
      `SELECT id, title, content, scope_type, scope_id FROM memories
    WHERE tier = 'core' AND status = 'active' AND ((scope_type = 'project' AND scope_id = ?)
      OR (scope_type = 'group' AND scope_id IN (SELECT value FROM json_each(?))))
    ORDER BY CASE scope_type WHEN 'project' THEN 0 ELSE 1 END, updated_at DESC, id`,
    )
    .all(
      ctx.project.id,
      JSON.stringify(groups.map((group) => group.id)),
    ) as unknown as CoreMemory[]
  return rows.map((memory) => {
    const group = groups.find((item) => item.id === memory.scope_id)
    if (
      memory.scope_type === 'group' &&
      (!group || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(group.slug))
    ) {
      throw new Error('Invalid projection group slug')
    }
    if (!/^[a-z0-9-]{1,64}$/i.test(memory.id))
      throw new Error('Invalid projection memory ID')
    const folder =
      memory.scope_type === 'project' ? 'project' : `groups/${group?.slug}`
    return { ...memory, path: `${folder}/${memory.id}.md` }
  })
}

function label(value: string): string {
  return Array.from(value.replace(/[\x00-\x1f\x7f]/g, ' '))
    .slice(0, 120)
    .join('')
}

function index(
  ctx: Context,
  files: ReturnType<typeof filesFor>,
  dir?: string,
): string {
  const lines = [
    `# GhostMem · ${label(ctx.project.name)}`,
    '',
    'Browse the core memory paths below, or use `memory_search` and `memory_read` for core and episodic memory.',
    'For transcripts, use `memory_search` with `layers: ["transcript"]` and `memory_read` with `session_id`.',
    'Use `memory_save` and `memory_update` for changes. Core proposals may require human review.',
    '',
    '## Attached groups',
  ]
  const groups = attachedGroups(ctx)
  for (const group of groups.slice(0, 20))
    lines.push(`- ${label(group.name)} (\`${group.slug}\`)`)
  if (groups.length === 0) lines.push('- None')
  if (groups.length > 20)
    lines.push('- Use `memory_context` to see all attached groups.')
  lines.push('', '## Core memories')
  if (files.length === 0) lines.push('- None')

  const more = '- Use `memory_search` to find more core memories.'
  // Reserve room for the search pointer whenever the index is truncated.
  while (Buffer.byteLength(`${lines.join('\n')}\n${more}\n`) >= 6000) {
    lines.splice(7, 1)
  }
  for (const file of files) {
    const path = dir ? `${dir}/${file.path}` : file.path
    const line = `- \`${path}\` — ${label(file.title)}`
    if (
      lines.length >= 118 ||
      Buffer.byteLength(`${lines.join('\n')}\n${line}\n${more}\n`) >= 6000
    ) {
      lines.push(more)
      break
    }
    lines.push(line)
  }
  return `${lines.join('\n')}\n`
}

export function renderIndex(db: DB, ctx: Context): string {
  const dirs = new Set(
    ctx.project.bindings
      .filter((binding) => binding.git_mode !== 'mcp-only')
      .map((binding) => binding.projection_dir),
  )
  const dir = dirs.size === 1 ? dirs.values().next().value : undefined
  return index(ctx, filesFor(db, ctx), dir)
}

export function renderFiles(
  db: DB,
  ctx: Context,
  dir: string,
  bindingId: string,
): Map<string, Buffer> {
  const memories = filesFor(db, ctx)
  const files = new Map<string, Buffer>()
  for (const item of memories)
    files.set(
      `${dir}/${item.path}`,
      Buffer.from(`# ${label(item.title)}\n\n${item.content}\n`),
    )
  files.set(`${dir}/index.md`, Buffer.from(index(ctx, memories)))
  const hashes = Object.fromEntries(
    Array.from(files, ([path, data]) => [path, hash(data)]),
  )
  files.set(
    `${dir}/.manifest.json`,
    Buffer.from(
      `${JSON.stringify({ version: 1, binding_id: bindingId, files: hashes }, null, 2)}\n`,
    ),
  )
  return files
}
