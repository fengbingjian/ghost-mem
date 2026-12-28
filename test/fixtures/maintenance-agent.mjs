#!/usr/bin/env node
import { appendFileSync, readFileSync, existsSync } from 'node:fs'

if (process.argv.includes('--version')) console.log('1.0')
else if (process.argv.includes('--help')) console.log('--print --mode json --no-session --no-tools --no-extensions --no-skills --no-prompt-templates --no-context-files --no-mcp --no-approve')
else {
  const prompt = readFileSync(0, 'utf8')
  const rows = JSON.parse(prompt.split('Memories: ')[1])
  const log = process.env.TMPDIR + '/prompt.log'
  appendFileSync(log, JSON.stringify({ rows, pid: process.pid, length: prompt.length }) + '\n')
  if (existsSync(log + '.pause') || (existsSync(log + '.pause-second') && rows.some(row => row.title === 'Tax B'))) await new Promise(resolve => setTimeout(resolve, 30000))
  if (existsSync(log + '.fail-second') && rows.some(row => row.title === 'Tax B')) process.exit(1)
  const proposals = []
  function propose(kind, action, titles, payload) {
    const targets = titles.map(title => rows.find(row => row.title === title))
    if (targets.some(row => !row)) return
    proposals.push({ kind, action, dedupe_key: titles.join(':') + action, rationale: '复核 ' + titles.join(' / '),
      target_ids: targets.map(row => row.id), expected_versions: targets.map(row => row.version), payload })
  }
  const left = rows.find(row => row.title === 'Left')
  const right = rows.find(row => row.title === 'Right')
  if (left && right && !existsSync(log + '.omit-conflict')) propose('conflict', 'manual_review', ['Left','Right'], { conflicts: ['端口设置不一致'],
    evidence: [{ id: left.id, quote: 'port 3000' }, { id: right.id, quote: 'missing quote' }] })
  if (left && existsSync(log + '.classify-left')) propose('taxonomy', 'reclassify', ['Left'], { category: 'operations' })
  const keep = rows.find(row => row.title === 'Keep')
  if (keep) propose('duplicate', 'merge', ['Keep','Copy'], { keep_id: keep.id,
    fields: { title: 'Merged', content: 'Combined text', category: 'operations', confidence: 0.9 } })
  for (const row of rows) if (row.title.startsWith('Tax')) propose('taxonomy', 'reclassify', [row.title], { category: 'operations', tags: ['build'] })
  propose('stale', 'archive', ['Old'], {})
  propose('stale', 'revise', ['Revise'], { fields: { content: 'Suggested' } })
  console.log(JSON.stringify({ schema: 'ghostmem.maintenance.v1', proposals }))
}
