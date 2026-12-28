#!/usr/bin/env node
import { appendFileSync, readFileSync, existsSync } from 'node:fs'
if (process.argv.includes('--version')) console.log('1.0')
else if (process.argv.includes('--help')) console.log('--print --mode json --no-session --no-tools --no-extensions --no-skills --no-prompt-templates --no-context-files --no-mcp --no-approve')
else {
  const prompt = readFileSync(0, 'utf8')
  const target = JSON.parse(prompt.split('Target: ')[1].split('\n')[0])
  const docs = JSON.parse(prompt.split('Documents: ')[1])
  const log = process.env.TMPDIR + '/prompt.log'
  appendFileSync(log, JSON.stringify({ docs, pid: process.pid }) + '\n')
  const count = existsSync(log + '.count') ? Number(readFileSync(log + '.count', 'utf8')) : 1
  const proposals = Array.from({ length: count }, (_, index) => ({ ...target, category: 'operations',
    title: '构建流程 ' + index, summary: '项目构建前先检查类型', content: '运行 npm run typecheck ' + index,
    topic: '构建', tags: ['验证'], confidence: 0.95 }))
  if (existsSync(log + '.pause') || (docs.length === 3 && existsSync(log + '.pause-second'))) await new Promise(resolve => setTimeout(resolve, 30000))
  console.log(JSON.stringify({ schema: 'ghostmem.import.v1', proposals }))
}
