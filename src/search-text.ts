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
