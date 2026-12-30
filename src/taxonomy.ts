import { createHash } from 'node:crypto'

export const categories = [
  { id: 'overview', title: '项目概览', description: '项目定位、仓库地图、模块关系、关键入口与资源位置' },
  { id: 'architecture', title: '架构与决策', description: '系统架构、模块边界、技术选型与长期设计决策' },
  { id: 'conventions', title: '开发规范', description: '编码、测试、依赖、发布与协作中应遵守的规范' },
  { id: 'operations', title: '操作与工具', description: '操作步骤、发版与运维 SOP、常用命令、工具链、环境配置和脚本用法' },
  { id: 'contracts', title: '接口与约定', description: 'API 契约、字段单位、错误码、状态机与协议' },
  { id: 'pitfalls', title: '踩坑与注意事项', description: '已知陷阱、历史故障、易错边界与规避方法' },
  { id: 'preferences', title: '工作偏好', description: '工作流习惯、回复风格、Git 提交与协作偏好' },
] as const

export type Category = (typeof categories)[number]['id']
export const categoryIds = categories.map(({ id }) => id)
export const categoryTitles = Object.fromEntries(categories.map(({ id, title }) => [id, title])) as Record<Category, string>

export function coreCategory(raw: unknown): Category {
  const category = categoryIds.find((id) => id === raw)
  if (!category) throw Error(`Invalid core category. Choose ${categoryIds.join(', ')}`)
  return category
}

const topicHints: Record<Category, string[]> = {
  overview: ['project-map', '项目地图', '项目概览'],
  architecture: ['decisions', 'decision', 'adr', '架构决策', '架构与决策'],
  conventions: ['rule', 'rules', '开发规范', '规则'],
  operations: ['operation', 'ops', 'runbook', 'runbooks', 'playbook', 'playbooks', 'sop', 'toolchain', 'scripts', 'commands', '操作手册', '工具链', '操作与工具', '脚本', '命令', '运维'],
  contracts: ['接口与约定', '接口契约'],
  pitfalls: ['gotchas', '踩坑', '踩坑与注意事项'],
  preferences: ['工作偏好'],
}
const genericTopics = new Set(['notes', 'note', 'general', 'misc', '杂项', '笔记'])

export type TopicWarning = { suggestedCategory: Category | null; message: string }

export function diagnoseTopic(rawTopic: unknown): TopicWarning | null {
  if (typeof rawTopic !== 'string') return null
  const topic = rawTopic.trim().toLowerCase()
  if (genericTopics.has(topic)) {
    return { suggestedCategory: null, message: '建议留空领域专题，零散关键词可放在标签中。' }
  }
  const suggestedCategory = categoryIds.find((id) => id === topic || topicHints[id].includes(topic))
  if (!suggestedCategory) return null
  return { suggestedCategory, message: `通常属于「${categoryTitles[suggestedCategory]}」，建议采用该分类并清空领域专题。` }
}

export function normalizeTopic(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw !== 'string' || /[\p{Cc}\p{Cs}\p{Bidi_Control}/\\]|\.\./u.test(raw))
    throw new Error('Invalid topic: controls, slashes and consecutive dots are forbidden')
  const topic = raw.normalize('NFC').trim().replace(/\s+/gu, ' ')
  if (!topic) return null
  if ([...topic].length > 64) throw new Error('Topic must be at most 64 characters')
  return topic
}

const topicHash = (topic: string) => createHash('sha256').update(topic).digest('hex')

export function topicSlug(raw: string): string {
  const topic = normalizeTopic(raw)
  if (!topic) throw new Error('Topic is required')
  const slug = topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  // Reserve hashed filenames and Windows device names.
  if (/^[\x20-\x7e]+$/.test(topic) && slug && !/^(?:topic-[a-f0-9]{12,64}|con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(slug))
    return slug
  return `topic-${topicHash(topic).slice(0, 12)}`
}

export function topicFileSlugs(topics: Iterable<string>): Map<string, string> {
  const groups = new Map<string, string[]>()
  for (const topic of new Set(topics)) {
    const slug = topicSlug(topic)
    const names = groups.get(slug) ?? []
    names.push(topic)
    groups.set(slug, names)
  }
  const used = new Set(groups.keys())
  const slugs = new Map<string, string>()
  for (const [slug, names] of groups) {
    for (const topic of names.sort()) {
      let path = slug
      if (names.length > 1) {
        const hash = topicHash(topic)
        path = `topic-${hash}`
        for (let suffix = 2; used.has(path); suffix++) path = `topic-${hash}-${suffix}`
        used.add(path)
      }
      slugs.set(topic, path)
    }
  }
  return slugs
}

export function projectLinkSlugs(projects: ReadonlyArray<{ id: string; name: string }>): Map<string, string> {
  const targets = projects.map(({ id, name }) => ({
    id, digest: topicHash(id),
    base: name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project',
  })).sort((a, b) => a.id.localeCompare(b.id))
  const candidate = (target: typeof targets[number], length: number) =>
    `${target.base.slice(0, 63 - length).replace(/-$/, '')}-${target.digest.slice(0, length)}`
  const used = new Set(targets.map((target) => candidate(target, 12)))
  const assigned = new Set<string>()
  return new Map(targets.map((target) => {
    const initial = candidate(target, 12)
    let slug = initial
    if (assigned.has(initial)) {
      for (let length = 13; length <= 62; length++) {
        slug = candidate(target, length)
        if (!used.has(slug)) break
      }
      if (used.has(slug)) slug = `project-${target.id}`
      used.add(slug)
    }
    assigned.add(slug)
    return [target.id, slug]
  }))
}

export function documentPath({ category, topic, groupSlug, linkSlug, locality, slug, global }: {
  category: string; topic?: string | null; groupSlug?: string; linkSlug?: string; locality?: string; slug?: string; global?: boolean
}): string {
  if (global && (groupSlug !== undefined || linkSlug !== undefined)) throw Error('Invalid global projection scope')
  if (groupSlug !== undefined && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(groupSlug))
    throw new Error('Invalid projection group slug')
  if (slug !== undefined && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw Error('Invalid projection topic slug')
  if (linkSlug !== undefined && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(linkSlug))
    throw new Error('Invalid linked project slug')
  if (locality === 'machine') {
    if (linkSlug) return `local/links/${linkSlug}.md`
    if (groupSlug) return `local/groups/${groupSlug}.md`
    return global ? 'local/global.md' : 'local/project.md'
  }
  const root = linkSlug ? `links/${linkSlug}` : groupSlug ? `groups/${groupSlug}` : global ? 'global' : 'project'
  coreCategory(category)
  return topic ? `${root}/topics/${slug ?? topicSlug(topic)}.md` : `${root}/${category}.md`
}
