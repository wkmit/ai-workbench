import {
  BookOpen,
  Bot,
  Braces,
  ClipboardList,
  FileText,
  FolderKanban,
  KeyRound,
  Plug,
  Workflow
} from 'lucide-react'
import type { AppView } from './App'

const CONTENT: Partial<Record<AppView, { title: string; eyebrow: string; description: string; phase: string; icon: React.ComponentType<{ size?: number }> }>> = {
  projects: {
    title: '项目',
    eyebrow: 'PROJECTS',
    description: '业务单元、版本与项目结构。将在 Phase 1 接入本地项目 CRUD 与版本管理。',
    phase: 'Phase 1',
    icon: FolderKanban
  },
  requirements: {
    title: '需求',
    eyebrow: 'REQUIREMENTS',
    description: '需求点、设计流程、验收标准与需求级原型。将在 Phase 1 接入。',
    phase: 'Phase 1',
    icon: ClipboardList
  },
  docs: {
    title: '项目文档',
    eyebrow: 'DOCUMENTS',
    description: '工作空间内的项目文档、文件预览与导出。将在 Phase 1 接入。',
    phase: 'Phase 1',
    icon: FileText
  },
  prd: {
    title: 'PRD 工坊',
    eyebrow: 'PRD STUDIO',
    description: 'PRD 按版本维护，原型按需求生成。将在 Phase 1 接入。',
    phase: 'Phase 1',
    icon: Braces
  },
  brp: {
    title: 'BRP',
    eyebrow: 'BRP',
    description: 'BRP 功能菜单已预留，暂未开发。',
    phase: '待开发',
    icon: FileText
  },
  manual: {
    title: '操作手册',
    eyebrow: 'OPERATION MANUAL',
    description: '操作手册功能菜单已预留，暂未开发。',
    phase: '待开发',
    icon: FileText
  },
  knowledge: {
    title: '知识库',
    eyebrow: 'KNOWLEDGE BASE',
    description: 'Embedded RAG 文档索引与知识来源。当前已接入最小项目上下文与 FlowRAG 路径检索。',
    phase: 'Phase 1',
    icon: BookOpen
  },
  skills: {
    title: '技能',
    eyebrow: 'AGENT SKILLS',
    description: '可编辑 SKILL.md 与内容版本记录。将在 Phase 2 接入。',
    phase: 'Phase 2',
    icon: Bot
  },
  workflows: {
    title: '工作流',
    eyebrow: 'WORKFLOWS',
    description: '工作流编排、项目绑定与运行记录。将在 Phase 2 接入。',
    phase: 'Phase 2',
    icon: Workflow
  },
  mcp: {
    title: 'MCP 接入',
    eyebrow: 'MCP INTEGRATION',
    description: '本地 MCP 服务、工具授权与人工确认。将在 Phase 2 接入。',
    phase: 'Phase 2',
    icon: Plug
  },
  vault: {
    title: '密码箱',
    eyebrow: 'SECURE VAULT',
    description: '环境、密码箱与同地址多账号。将在 Phase 1 接入本地加密存储。',
    phase: 'Phase 1',
    icon: KeyRound
  }
}

export default function PlaceholderPage({ view }: { view: AppView }): React.JSX.Element {
  const content = CONTENT[view] || {
    title: '功能',
    eyebrow: 'MODULE',
    description: '该模块正在开发中。',
    phase: 'Phase 1',
    icon: FolderKanban
  }
  const Icon = content.icon
  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">{content.eyebrow}</div>
          <h1>{content.title}</h1>
          <p className="subtle">{content.description}</p>
        </div>
        <div className="head-actions">
          <span className="tag navy">{content.phase}</span>
        </div>
      </div>
      <section className="placeholder-panel panel">
        <div className="placeholder-icon"><Icon size={34} /></div>
        <h2>模块将在后续阶段接入</h2>
        <p>当前 Phase 1 已打通：工作空间选择、本地 SQLite、项目/业务单元/版本、需求与需求点、项目文档、版本 PRD、看板、总控三模式、LangGraph、FlowRAG 最小路径与模型配置门禁。</p>
        <button className="btn" type="button" onClick={() => window.location.reload()}>刷新界面</button>
      </section>
    </>
  )
}
