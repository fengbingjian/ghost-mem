#!/usr/bin/env node
import { appendFileSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs'

if (process.argv.includes('--version')) console.log('1.0')
else if (process.argv.includes('--help')) console.log('--print --mode json --no-session --tools --no-extensions --no-skills --no-prompt-templates --no-context-files --no-mcp --no-approve')
else {
  const prompt = readFileSync(0, 'utf8')
  const index = readFileSync('INDEX.md', 'utf8')
  const rows = readdirSync('items').map(name => {
    const file = readFileSync('items/' + name, 'utf8')
    const [ref, fields, truncated, redacted] = file.split('\n', 4)
    return { ref: ref.slice(2), ...JSON.parse(fields), truncated: truncated.endsWith('true'), redacted: redacted.endsWith('true'),
      content: file.slice(file.indexOf('## 正文\n') + 6), size: Buffer.byteLength(file) }
  })
  const log = process.env.TMPDIR + '/prompt.log'
  const modes = ['.', 'items', 'INDEX.md', 'items/' + rows[0].ref + '.md'].map(path => statSync(path).mode & 0o777)
  appendFileSync(log, JSON.stringify({ rows, index, prompt, modes, cwd: process.cwd(), pid: process.pid }) + '\n')
  const second = rows.some(row => row.title === 'Tax B')
  if (existsSync(log + '.pause') || (existsSync(log + '.pause-second') && second)) await new Promise(resolve => setTimeout(resolve, 30000))
  if (existsSync(log + '.fail-second') && second) process.exit(1)
  const operations = []
  function propose(action, titles, data = {}) {
    const targets = titles.map(title => rows.find(row => row.title === title)?.ref)
    if (targets.some(ref => !ref)) return
    operations.push({ action, targets, reason: '复核 ' + titles.join(' / '), ...data })
  }
  const left = rows.find(row => row.title === 'Left')
  const right = rows.find(row => row.title === 'Right')
  if (left && right && !existsSync(log + '.omit-conflict')) propose('conflict', ['Left','Right'], {
    evidence: [{ ref: left.ref, quote: 'port 3000' }, { ref: right.ref, quote: 'missing quote' }] })
  if (left && existsSync(log + '.classify-left')) propose('update', ['Left'], { fields: { category: 'operations' } })
  const keep = rows.find(row => row.title === 'Keep')
  if (keep) propose('merge', ['Keep','Copy'], { keep: keep.ref,
    fields: { title: 'Merged', content: 'Combined text', category: 'operations' } })
  for (const row of rows) if (row.title.startsWith('Tax')) propose('update', [row.title], { fields: { category: 'operations', tags: ['build'] } })
  propose('archive', ['Old'])
  propose('update', ['Revise'], { fields: { content: 'Suggested' } })
  if (existsSync(log + '.operations')) operations.splice(0, operations.length, ...JSON.parse(readFileSync(log + '.operations', 'utf8')))
  console.log(JSON.stringify({ schema: 'ghostmem.maintenance.v1', summary: existsSync(log + '.summary') ? readFileSync(log + '.summary', 'utf8') : '本组整理结果', operations }))
}
