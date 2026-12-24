import { snapshot, type ConfigSnapshot } from './config.js'
import type { DB } from './db.js'
import { visibleMemory } from './locality.js'
import { loadMachine } from './machine.js'
import { seedTemplateMemories } from './memory.js'
import { changeDetailed, newTemplate, projectionConflicts } from './projects.js'

const presets = [
  {
    slug: 'frontend', category: 'conventions', name: '前端开发规范', description: '约定前端状态管理、组件边界和异步请求行为。',
    memories: [
      { title: '状态与数据流隔离', content: '将服务端数据交给查询缓存管理，将表单、弹窗和临时交互状态保留在对应组件。跨组件共享前先确认唯一事实来源，派生值通过计算生成。更新状态时保持数据流可追踪，避免多个副本相互同步。' },
      { title: '组件职责与交互边界', content: '展示组件通过参数接收数据并通过事件暴露意图，页面负责发起业务操作。所有可操作控件支持键盘和明确的焦点状态，表单关联标签，并覆盖空态、加载态、禁用态和反馈状态。' },
      { title: '异步请求与错误处理', content: '在页面退出或查询参数变化时取消旧请求，避免过期响应覆盖最新结果。对重复提交设置互斥或幂等保护。将可恢复的网络错误转为可见提示和重试入口，保留用户已输入的数据。' },
    ],
  },
  {
    slug: 'backend', category: 'conventions', name: '后端服务规范', description: '约定请求验证、数据库一致性和服务可观测性。',
    memories: [
      { title: '输入校验与错误模型', content: '在服务边界校验输入类型、长度、枚举和业务约束，并校验调用者对目标资源的权限。用稳定的错误标识区分输入无效、权限不足、状态冲突和内部异常。响应只暴露调用者能处置的信息。' },
      { title: '数据库事务与幂等性', content: '在同一事务内提交必须保持一致的数据库变更。用唯一约束或条件更新防止并发重复处理。跨服务副作用通过可重试的持久任务提交，重复执行时返回已存在的结果。' },
      { title: '日志脱敏与可观测性', content: '记录请求 ID、操作名称、结果、耗时和稳定错误码，便于关联日志与指标。凭证、请求原文和个人数据在进入日志前脱敏。告警以错误率、延迟和队列积压等可运维信号为依据。' },
    ],
  },
  {
    slug: 'api-design', category: 'contracts', name: 'API 设计契约', description: '统一 API 响应、版本兼容、分页、鉴权和幂等约定。',
    memories: [
      { title: '统一响应与错误码', content: '使用符合 HTTP 语义的状态码，并为错误返回稳定的机器可读错误码、简要说明和请求 ID。字段验证失败时返回字段路径和原因。将成功响应、错误结构和示例维护在接口契约中。' },
      { title: '版本兼容与分页约定', content: '将增加可选字段作为兼容演进的默认方式。移除字段或改变含义时提供新版本和迁移期。分页使用稳定的排序及唯一决胜字段，游标由服务端生成，限制每页大小并明确结束信号。' },
      { title: '鉴权与幂等请求头', content: '通过 Authorization 请求头提交访问凭证，并按资源校验权限。对可重试的写入接受 Idempotency-Key，将键绑定到调用者、操作和请求体，重复请求返回原结果，键与载荷冲突时返回明确错误。' },
    ],
  },
  {
    slug: 'engineering-basics', category: 'conventions', name: '通用工程与 Git 规范', description: '约定变更边界、自动化验证和敏感配置处理。',
    memories: [
      { title: '变更范围与最小提交', content: '每组变更聚焦一个可说明的目标，保留无关修改与格式。提交前检查差异，确保新增、删除和重命名都符合目标。提交信息概括行为变化，并记录必要的兼容或迁移背景。' },
      { title: '自动化验证门禁', content: '变更后运行项目定义的类型检查、静态检查、构建和受影响测试。关键用户路径增加可复现的回归覆盖，发布时记录执行命令和结果。对失败或环境受限的验证准确说明现状。' },
      { title: '密钥与配置安全', content: '通过环境变量或受控的密钥服务提供密钥，按运行环境分离配置和权限。仓库中的配置样例使用占位值，诊断输出在保存前去除凭证。发现凭证泄露时撤销并轮换受影响的密钥。' },
    ],
  },
] as const

export function templatePresets() {
  return presets.map(({ slug, name, description, memories }) => ({ slug, name, description, memoryCount: memories.length }))
}

export function installPresets(db: DB, selection: string | string[], expectedConfigHash?: string) {
  const keys = new Set(typeof selection === 'string' ? [selection] : selection)
  for (const key of keys)
    if (key !== 'all' && !presets.some(({ slug }) => slug === key)) throw Error(`unknown preset: ${key}`)
  if (!keys.size) throw Error('select at least one preset')
  const selected = keys.has('all') ? presets : presets.filter(({ slug }) => keys.has(slug))
  const seeds: Parameters<typeof seedTemplateMemories>[1] = []
  return changeDetailed(db, (config) => {
    const installed = [], skipped = []
    for (const preset of selected) {
      const existing = config.templates.find(({ slug }) => slug === preset.slug)
      if (existing) {
        skipped.push(existing)
        continue
      }
      const template = newTemplate(preset)
      config.templates.push(template)
      installed.push(template)
      seeds.push({ id: template.id, category: preset.category, memories: preset.memories })
    }
    return { installed, skipped }
  }, expectedConfigHash, () => seedTemplateMemories(db, seeds))
}

export function templateDirectory(db: DB, snap: ConfigSnapshot = snapshot()) {
  const { templates, scopes, groups, projects } = snap.config
  const visible = visibleMemory(loadMachine().machine_id)
  const counts = new Map(db.prepare(`SELECT scope_id, count(*) n FROM memories m
    WHERE scope_type='template' AND status='active' AND ${visible.sql} GROUP BY scope_id`)
    .all(...visible.params).map((row) => [String(row.scope_id), Number(row.n)]))
  const references = new Map<string, number>()
  for (const owner of [scopes, ...groups, ...projects]) {
    for (const id of owner.templates) references.set(id, (references.get(id) ?? 0) + 1)
  }
  return {
    templates: templates.map((template) => ({ ...template, memoryCount: counts.get(template.id) ?? 0, referenceCount: references.get(template.id) ?? 0 })),
    presets: templatePresets(), scopesTemplates: scopes.templates, groups, projects,
    configHash: snap.hash, projectionConflicts: projectionConflicts(db),
  }
}
