import { categoryTitles, coreCategory } from './taxonomy.js'

const cjkRun =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}ー]+)/u
const words = /[\p{L}\p{M}\p{N}]+/gu

function tokens(text: string, indexing: boolean): string[] {
  const output: string[] = []
  for (const word of text.normalize('NFC').match(words) ?? []) {
    for (const [position, part] of word.split(cjkRun).entries()) {
      if (!part) continue
      if (position % 2 === 0) {
        output.push(part)
        continue
      }
      const chars = [...part]
      if (chars.length === 1) output.push(chars[0])
      else {
        for (let i = 1; i < chars.length; i++)
          output.push(chars[i - 1] + chars[i])
        if (indexing) for (const char of chars) output.push(char)
      }
    }
  }
  return output
}

export function tokenizeForFtsIndex(text: string): string {
  return tokens(text, true).join(' ')
}

export function titleTokens(text: string): string[] {
  return [...new Set(tokens(text, false).map((t) => t.toLowerCase()).filter((t) => [...t].length >= 2))]
}

export function buildFtsQuery(query: string): string {
  const unique = new Set(tokens(query, false))
  if (unique.size > 128)
    throw new Error('Search query exceeds 128 distinct terms')
  return [...unique].map((token) => `"${token}"`).join(' AND ')
}

const commonWords = new Set([
  'a', 'an', 'the', 'and', 'or', 'to', 'for', 'in', 'on', 'at', 'from', 'of', 'with', 'by',
  'is', 'are', 'was', 'were', 'be', 'it', 'that', 'this', 'these', 'those', 'my', 'our', 'your',
  'their', 'its', 'me', 'i', 'we', 'you', 'they', 'them', 'he', 'she', 'his', 'her', 'have', 'had',
  'has', 'do', 'did', 'does', 'will', 'would', 'can', 'could', 'should', 'please', 'as', 'if',
  'when', 'what', 'where', 'why', 'how', 'which', 'who', 'about', 'into', 'over', 'before', 'after', 'per', 'each',
])

const taskWords = new Set([
  'send', 'write', 'give', 'create', 'add', 'use', 'make', 'tell', 'draft', 'check', 'update', 'pull', 'get', 'put',
  'using', 'need', 'want', 'ask', 'prepare', 'look', 'find', 'share', 'confirm', 'set', 'save', 'show', 'include',
  'take', 'up', 'out', 'all', 'any', 'only', 'now', 'next', 'last', 'first', 'new', 'current', 'latest', 'right',
  'appropriate', 'correct', 'relevant', 'usual', 'today', 'based', 'back', 'through', 'work', 'request', 'note',
  'message', 'email', 'calendar', 'event', 'follow', 'team', 'meeting', 'short', 'final', 'brief', 'document',
  'concise', 'summary', 'review', 'post', 'comment', 'inspect', 'record', 'notes', 'decision', 'personal', 'task', 'report',
  '请帮', '帮我', '我们', '这个', '那个', '一下', '如何', '怎么', '什么', '需要', '进行', '当前', '相关', '是否', '可以',
])

const taskObjects = new Set(['calendar', 'email', 'meeting', 'message', 'event', 'document', 'report', 'note', 'notes'])

export function buildTaskQueries(query: string) {
  const terms = new Set<string>()
  const objects = new Set<string>()
  for (const word of tokens(query.toLowerCase(), false)) {
    if (word.length < 2 || word === 'redacted' || commonWords.has(word) || /^\p{N}+$/u.test(word)) continue
    if (taskObjects.has(word)) objects.add(word)
    if (taskWords.has(word)) continue
    terms.add(word)
    if (terms.size === 64) break
  }
  // A short follow-up needs its object to distinguish, for example, a person's calendar from their other work.
  if (terms.size > 0 && terms.size <= 3) {
    for (const object of objects) terms.add(object)
  }
  const phrases = new Set<string>()
  for (const pair of query.toLowerCase().matchAll(/\b([a-z]+)(?=\s+([a-z]+)\b)/gu)) {
    if (terms.has(pair[1]) && terms.has(pair[2])) phrases.add(`${pair[1]} ${pair[2]}`)
    if (phrases.size === 8) break
  }
  const expression = (words: Set<string>) => [...words].map((word) => `"${word}"`).join(' OR ')
  return { keywords: expression(terms), phrases: expression(phrases) }
}

function requiresStrictMatch(query: string) {
  return /[\^*]|\b(?:AND|OR|NOT|NEAR)\b|(?:^|\s)--\S/u.test(query)
    || /(?:^|[\s`"'（(：:])(?:[.~]?\/|[a-z]:[\\/]|\\\\)\S/iu.test(query)
    || /(?:^|[^a-z0-9])(?:v\d+\.\d+|\d+\.\d+\.\d+|e\d{2,}|ts\d{3,}|err_\w+|0x[0-9a-f]+|http\s+[45]\d\d)(?![a-z0-9])/iu.test(query)
    || /(?:错误码|状态码|error|status)\s*[:：]?\s*[45]\d\d\b/iu.test(query)
}

export function buildBroadenedFtsQuery(query: string): string | null {
  const normalized = query.normalize('NFC')
  if (requiresStrictMatch(normalized)) return null
  const groups = normalized.match(words) ?? []
  if (groups.length < (cjkRun.test(normalized) ? 2 : 3)) return null
  if (normalized.split(/\s+/u).length <= 2 && /[`"()[\]{}\\/=_-]|\S\.\S|(?:^|\s)\d+(?:\s|$)/u.test(normalized)) return null

  const clauses = new Set<string>()
  let hasText = false
  for (const group of groups) {
    const key = group.toLowerCase()
    if (commonWords.has(key)) continue
    if (/\p{L}/u.test(key)) hasText = true
    // The index appends single characters after each CJK run, so a phrase cannot span runs.
    const parts = key.split(cjkRun).filter(Boolean).map((part) => `"${tokens(part, false).join(' ')}"`)
    clauses.add(parts.length === 1 ? parts[0] : `(${parts.join(' AND ')})`)
  }
  return hasText && clauses.size >= 2 ? [...clauses].join(' OR ') : null
}

export function coreCategorySearchText(raw: string): string {
  const category = coreCategory(raw)
  if (category === 'operations') {
    return tokenizeForFtsIndex('operations operation runbook playbook SOP 操作与工具 流程 工具链 环境 脚本 命令 运维')
  }
  if (category === 'preferences') {
    return tokenizeForFtsIndex('preferences preference 工作偏好 偏好 协作习惯 工作流')
  }
  return tokenizeForFtsIndex(`${category} ${categoryTitles[category]}`)
}
