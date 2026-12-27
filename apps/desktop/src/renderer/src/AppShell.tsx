import {
  BookOpen,
  BookOpenCheck,
  BookText,
  Bot,
  Braces,
  Brain,
  Check,
  ChevronDown,
  ClipboardList,
  Code2,
  FileText,
  FolderKanban,
  Info,
  KeyRound,
  Layers,
  LayoutDashboard,
  ListChecks,
  MonitorSmartphone,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Workflow
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { BootstrapData, GlobalSearchHit, ModelConfig, RequirementFocusTarget } from '../../shared/types'
import { providerNeedsApiKey } from '../../shared/modelPresets'
import type { AppView } from './App'
import AboutPage from './AboutPage'
import BoardPage from './BoardPage'
import BrpPage from './BrpPage'
import CodePage from './CodePage'
import CommandPalette, { type PaletteCommand } from './CommandPalette'
import ControlPage from './ControlPage'
import DeliveryCenterPage from './DeliveryCenterPage'
import DocsPage from './DocsPage'
import KnowledgePage from './KnowledgePage'
import McpPage from './McpPage'
import MemoryPage from './MemoryPage'
import NoProjectState from './NoProjectState'
import OperationManualPage from './OperationManualPage'
import OverviewPage from './OverviewPage'
import { usePersonalization } from './personalization'
import PlaceholderPage from './PlaceholderPage'
import PrdPage from './PrdPage'
import PrototypesPage from './PrototypesPage'
import ProjectsPage from './ProjectsPage'
import RequirementsPage from './RequirementsPage'
import SearchPage from './SearchPage'
import SettingsPage from './SettingsPage'
import SkillsPage from './SkillsPage'
import UsagePage from './UsagePage'
import VaultPage from './VaultPage'
import WorkflowsPage from './WorkflowsPage'

interface NavItem {
  id: AppView
  label: string
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>
  keywords?: string
}

interface NavGroup {
  id: string
  label: string
  items: NavItem[]
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: 'flow',
    label: '工作台',
    items: [
      { id: 'home', label: '总览', icon: LayoutDashboard, keywords: '首页 工作台 overview home' },
      { id: 'control', label: '总控', icon: Sparkles, keywords: 'AI 对话 会话 指令 control chat' },
      { id: 'board', label: '看板', icon: ListChecks, keywords: '待办 风险 board todo' },
      { id: 'delivery', label: '交付中心', icon: Layers, keywords: '交付 产物 基线 delivery' }
    ]
  },
  {
    id: 'assets',
    label: '项目资产',
    items: [
      { id: 'projects', label: '项目', icon: FolderKanban, keywords: '业务单元 版本 项目列表 projects' },
      { id: 'requirements', label: '需求', icon: ClipboardList, keywords: '需求点 澄清 requirements' },
      { id: 'docs', label: '项目文档', icon: FileText, keywords: '文档 资料 docs' },
      { id: 'prototypes', label: '原型', icon: MonitorSmartphone, keywords: '交互 初稿 prototypes' },
      { id: 'prd', label: 'PRD 工坊', icon: Braces, keywords: 'PRD 产品需求文档' },
      { id: 'brp', label: 'BRP', icon: BookText, keywords: '业务需求描述 BRP' },
      { id: 'manual', label: '操作手册', icon: BookOpenCheck, keywords: '用户手册 业务用户 项目产出 manual user guide' },
      { id: 'code', label: '代码库', icon: Code2, keywords: '代码 索引 仓库 code' }
    ]
  },
  {
    id: 'intelligence',
    label: '智能引擎',
    items: [
      { id: 'memory', label: 'AI 记忆', icon: Brain, keywords: '记忆 上下文 memory' },
      { id: 'knowledge', label: '知识库', icon: BookOpen, keywords: '知识 检索 向量 knowledge' },
      { id: 'skills', label: '技能', icon: Bot, keywords: 'Skill 技能 skills' },
      { id: 'workflows', label: '工作流', icon: Workflow, keywords: '自动化 流程 workflows' },
      { id: 'mcp', label: 'MCP 接入', icon: Plug, keywords: 'MCP 工具 接入' }
    ]
  },
  {
    id: 'tools',
    label: '工具与系统',
    items: [
      { id: 'vault', label: '密码箱', icon: KeyRound, keywords: '密码 凭据 vault' },
      { id: 'usage', label: '使用说明', icon: BookOpen, keywords: '帮助 说明 usage help' },
      { id: 'settings', label: '设置', icon: Settings, keywords: '模型 配置 提供商 settings' },
      { id: 'about', label: '关于', icon: Info, keywords: '版本 关于 about' }
    ]
  }
]

const PALETTE_COMMANDS: PaletteCommand[] = NAV_GROUPS.flatMap((group) => group.items.map((item) => ({
  id: item.id,
  label: item.label,
  group: group.label,
  keywords: item.keywords,
  icon: item.icon
})))

const DEFAULT_COLLAPSED_GROUPS = ['intelligence', 'tools']
const NAV_COLLAPSED_KEY = 'workbench.nav.collapsed'
const NAV_GROUPS_KEY = 'workbench.nav.groups'

function readCollapsedGroups(): Set<string> {
  try {
    const raw = window.localStorage.getItem(NAV_GROUPS_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) return new Set(parsed.filter((item): item is string => typeof item === 'string'))
    }
  } catch {
    // Ignore unavailable or malformed local preferences.
  }
  return new Set(DEFAULT_COLLAPSED_GROUPS)
}

function readNavCollapsed(): boolean {
  try {
    return window.localStorage.getItem(NAV_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

interface Props {
  bootstrap: BootstrapData
  view: AppView
  onViewChange: (view: AppView) => void
  requirementFocus: RequirementFocusTarget | null
  onOpenRequirements: (target?: Omit<RequirementFocusTarget, 'key'>) => void
  docFocusId: string
  prdFocusVersionId: string
  onOpenSearchHit: (hit: GlobalSearchHit) => Promise<void>
  onSwitchWorkspace: () => void
  onRefreshBootstrap: () => Promise<void>
  onModelConfigChange: (config: ModelConfig) => void
  controlDraft: { key: number; text: string } | null
  onUsePromptWithControl: (text: string) => void
  onOpenOnboarding: () => void
  searchQuery: string
  onGlobalSearch: (query: string) => void
}

export default function AppShell({
  bootstrap,
  view,
  onViewChange,
  requirementFocus,
  onOpenRequirements,
  docFocusId,
  prdFocusVersionId,
  onOpenSearchHit,
  onSwitchWorkspace,
  onRefreshBootstrap,
  onModelConfigChange,
  controlDraft,
  onUsePromptWithControl,
  onOpenOnboarding,
  searchQuery,
  onGlobalSearch
}: Props): React.JSX.Element {
  const { t } = usePersonalization()
  const { project, workspace, modelConfig } = bootstrap
  const selectedModel = modelConfig.models?.find((item) => item.id === modelConfig.selectedModelId)
    || modelConfig.models?.find((item) => item.model === modelConfig.model)
  const modelLabel = modelConfig.provider === 'demo'
    ? t('演示模式')
    : providerNeedsApiKey(modelConfig.provider) && !modelConfig.hasApiKey
      ? t('未配置 SK')
      : modelConfig.provider === 'ollama'
        ? t('本地模型')
        : selectedModel?.label || modelConfig.model
  const modelTone = modelConfig.provider === 'demo'
    ? 'navy'
    : providerNeedsApiKey(modelConfig.provider) && !modelConfig.hasApiKey
      ? 'orange'
      : 'green'
  const [projectMenuOpen, setProjectMenuOpen] = useState(false)
  const [projectSwitching, setProjectSwitching] = useState(false)
  const [projectMenuError, setProjectMenuError] = useState('')
  const [navCollapsed, setNavCollapsed] = useState<boolean>(readNavCollapsed)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(readCollapsedGroups)
  const [commandOpen, setCommandOpen] = useState(false)
  const projectMenuRef = useRef<HTMLDivElement>(null)
  const navRef = useRef<HTMLElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const openCommandPalette = useCallback((): void => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setCommandOpen(true)
  }, [])

  const closeCommandPalette = useCallback((): void => {
    setCommandOpen(false)
    window.setTimeout(() => previousFocusRef.current?.focus(), 0)
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        openCommandPalette()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [openCommandPalette])

  useEffect(() => {
    try {
      window.localStorage.setItem(NAV_COLLAPSED_KEY, navCollapsed ? '1' : '0')
    } catch {
      // Local preferences are optional.
    }
  }, [navCollapsed])

  useEffect(() => {
    try {
      window.localStorage.setItem(NAV_GROUPS_KEY, JSON.stringify([...collapsedGroups]))
    } catch {
      // Local preferences are optional.
    }
  }, [collapsedGroups])

  const activeGroupId = NAV_GROUPS.find((group) => group.items.some((item) => item.id === view))?.id

  useEffect(() => {
    if (!activeGroupId) return
    setCollapsedGroups((current) => {
      if (!current.has(activeGroupId)) return current
      const next = new Set(current)
      next.delete(activeGroupId)
      return next
    })
  }, [activeGroupId])

  useEffect(() => {
    const active = navRef.current?.querySelector<HTMLElement>('.nav-item.active')
    active?.scrollIntoView({ block: 'nearest' })
  }, [view, collapsedGroups, navCollapsed])

  useEffect(() => {
    if (!projectMenuOpen) return
    const onMouseDown = (event: MouseEvent): void => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(event.target as Node)) setProjectMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setProjectMenuOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [projectMenuOpen])

  const switchProject = async (projectId: string): Promise<void> => {
    if (projectSwitching || !project || projectId === project.id) {
      setProjectMenuOpen(false)
      return
    }
    setProjectSwitching(true)
    setProjectMenuError('')
    try {
      await window.workbench.projects.setCurrent(projectId)
      setProjectMenuOpen(false)
      await onRefreshBootstrap()
    } catch (caught) {
      setProjectMenuError(caught instanceof Error ? caught.message : '切换项目失败')
    } finally {
      setProjectSwitching(false)
    }
  }

  const toggleNavGroup = (groupId: string): void => {
    setCollapsedGroups((current) => {
      const next = new Set(current)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
  }

  let content: ReactNode
  const needsProject = view !== 'projects' && view !== 'settings' && view !== 'usage' && view !== 'about'
  if (!project && needsProject) {
    content = <NoProjectState onGoProjects={() => onViewChange('projects')} />
  } else if (view === 'home') {
    content = (
      <OverviewPage
        bootstrap={bootstrap}
        onNavigate={onViewChange}
        onOpenRequirement={(requirementId) => onOpenRequirements({ requirementId })}
        onUsePrompt={onUsePromptWithControl}
      />
    )
  } else if (view === 'control') {
    content = null
  } else if (view === 'delivery') {
    content = (
      <DeliveryCenterPage
        bootstrap={bootstrap}
        onRefresh={onRefreshBootstrap}
        onNavigate={(next) => onViewChange(next)}
      />
    )
  } else if (view === 'board') {
    content = (
      <BoardPage
        bootstrap={bootstrap}
        onRefresh={onRefreshBootstrap}
        onOpenRequirement={(requirementId) => onOpenRequirements({ requirementId })}
        onOpenControl={() => onViewChange('control')}
        onOpenPrd={() => onViewChange('prd')}
      />
    )
  } else if (view === 'search') {
    content = <SearchPage initialQuery={searchQuery} onOpenHit={onOpenSearchHit} />
  } else if (view === 'projects') {
    content = (
      <ProjectsPage
        bootstrap={bootstrap}
        onRefresh={onRefreshBootstrap}
        onOpenRequirements={onOpenRequirements}
      />
    )
  } else if (view === 'requirements') {
    content = (
      <RequirementsPage
        bootstrap={bootstrap}
        onRefresh={onRefreshBootstrap}
        focusTarget={requirementFocus}
        onOpenControl={() => onViewChange('control')}
        onOpenPrd={() => onViewChange('prd')}
      />
    )
  } else if (view === 'docs') {
    content = <DocsPage bootstrap={bootstrap} onRefresh={onRefreshBootstrap} focusDocumentId={docFocusId} />
  } else if (view === 'code') {
    content = <CodePage bootstrap={bootstrap} onRefresh={onRefreshBootstrap} />
  } else if (view === 'prd') {
    content = <PrdPage bootstrap={bootstrap} onRefresh={onRefreshBootstrap} focusVersionId={prdFocusVersionId} />
  } else if (view === 'brp') {
    content = <BrpPage bootstrap={bootstrap} onRefresh={onRefreshBootstrap} />
  } else if (view === 'prototypes') {
    content = <PrototypesPage bootstrap={bootstrap} />
  } else if (view === 'settings') {
    content = <SettingsPage bootstrap={bootstrap} onModelConfigChange={onModelConfigChange} onRefresh={onRefreshBootstrap} />
  } else if (view === 'about') {
    content = <AboutPage />
  } else if (view === 'knowledge') {
    content = <KnowledgePage bootstrap={bootstrap} onRefresh={onRefreshBootstrap} />
  } else if (view === 'memory') {
    content = <MemoryPage bootstrap={bootstrap} onRefresh={onRefreshBootstrap} />
  } else if (view === 'skills') {
    content = <SkillsPage bootstrap={bootstrap} onRefresh={onRefreshBootstrap} />
  } else if (view === 'workflows') {
    content = <WorkflowsPage bootstrap={bootstrap} onRefresh={onRefreshBootstrap} />
  } else if (view === 'mcp') {
    content = <McpPage bootstrap={bootstrap} onRefresh={onRefreshBootstrap} />
  } else if (view === 'vault') {
    content = <VaultPage bootstrap={bootstrap} onRefresh={onRefreshBootstrap} />
  } else if (view === 'manual') {
    content = <OperationManualPage bootstrap={bootstrap} onRefresh={onRefreshBootstrap} />
  } else if (view === 'usage') {
    content = <UsagePage onOpenOnboarding={onOpenOnboarding} />
  } else {
    content = <PlaceholderPage view={view} />
  }

  return (
    <>
      <div className={`shell ${navCollapsed ? 'is-rail' : ''}`}>
        <a className="skip-link" href="#workbench-main">{t('跳到主要内容')}</a>
        <aside className="sidebar" aria-label={t('工作区导航')}>
          <div className="brand">
            <div className="brand-mark" aria-hidden="true">AI</div>
            <div className="brand-copy">
              <strong>{t('AI 工作台')}</strong>
              <span>{t('项目交付指挥台')}</span>
            </div>
          </div>

          <nav ref={navRef} className="nav" aria-label={t('主导航')}>
            {NAV_GROUPS.map((group) => {
              const collapsed = !navCollapsed && collapsedGroups.has(group.id)
              const groupLabel = t(group.label)
              return (
                <div className={`nav-group ${collapsed ? 'is-collapsed' : ''}`} key={group.id}>
                  <button
                    type="button"
                    className="nav-label nav-group-toggle"
                    aria-expanded={!collapsed}
                    aria-controls={`nav-group-${group.id}`}
                    onClick={() => toggleNavGroup(group.id)}
                    title={collapsed ? t('展开{group}', { group: groupLabel }) : t('收起{group}', { group: groupLabel })}
                  >
                    <span>{groupLabel}</span>
                    <ChevronDown size={13} aria-hidden="true" />
                  </button>
                  <div className="nav-group-items" id={`nav-group-${group.id}`} hidden={collapsed}>
                    {group.items.map((item) => {
                      const Icon = item.icon
                      const itemLabel = t(item.label)
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={`nav-item ${view === item.id ? 'active' : ''}`}
                          aria-current={view === item.id ? 'page' : undefined}
                          aria-label={itemLabel}
                          title={itemLabel}
                          onClick={() => onViewChange(item.id)}
                        >
                          <Icon size={17} strokeWidth={1.8} />
                          <span>{itemLabel}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </nav>

          <div className="sidebar-note">
            <span className="sidebar-note-kicker">{t('本地工作空间')}</span>
            <strong>{workspace.name}</strong>
            <small title={workspace.path}>{workspace.path}</small>
          </div>

          <div className="sidebar-footer">
            <span className="sidebar-footer-copy">{t('数据留在这台设备')}<br />{t('无需云端账号')}</span>
            <button type="button" className="sidebar-switch" onClick={onSwitchWorkspace} title={t('切换工作空间')} aria-label={t('切换工作空间')}>
              <RefreshCw size={12} />
              <span>{t('切换工作空间')}</span>
            </button>
          </div>

          <button
            type="button"
            className="sidebar-collapse"
            onClick={() => setNavCollapsed((current) => !current)}
            aria-label={navCollapsed ? t('展开导航') : t('收起导航')}
            title={navCollapsed ? t('展开导航') : t('收起导航')}
            aria-pressed={navCollapsed}
          >
            {navCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
            <span>{navCollapsed ? t('展开导航') : t('收起导航')}</span>
          </button>
        </aside>

        <div className="main">
          <header className="topbar">
            <div className="project-switch" ref={projectMenuRef}>
              <span className="project-label">{t('当前项目')}</span>
              {project ? (
                <button
                  type="button"
                  className="project-picker"
                  onClick={() => {
                    setProjectMenuError('')
                    setProjectMenuOpen((open) => !open)
                  }}
                  aria-expanded={projectMenuOpen}
                  title={t('切换当前项目')}
                >
                  <span className="project-dot" style={{ background: project.color }} />
                  <strong>{project.name}</strong>
                  <span className="project-version">{t(project.stage)}</span>
                  <ChevronDown size={15} className={`project-picker-chevron ${projectMenuOpen ? 'open' : ''}`} />
                </button>
              ) : (
                <div className="project-picker empty">
                  <span className="project-dot" />
                  <strong>{t('尚未选择项目')}</strong>
                  <span className="project-version">{t('空工作空间')}</span>
                </div>
              )}
              {projectMenuOpen && project ? (
                <div className="project-menu">
                  <div className="project-menu-head">
                    <span>{t('切换当前项目')}</span>
                    <small>{t('{count} 个项目', { count: bootstrap.projects.length })}</small>
                  </div>
                  <div className="project-menu-list">
                    {bootstrap.projects.map((item) => (
                      <button
                        type="button"
                        className={`project-menu-item ${item.id === project.id ? 'current' : ''}`}
                        key={item.id}
                        disabled={projectSwitching}
                        onClick={() => void switchProject(item.id)}
                      >
                        <span className="project-menu-dot" style={{ background: item.color }} />
                        <span className="project-menu-copy">
                          <strong>{item.name}</strong>
                          <small>{t(item.stage)} · {item.progress}%</small>
                        </span>
                        {item.id === project.id ? <Check size={15} /> : null}
                      </button>
                    ))}
                  </div>
                  {projectMenuError ? <div className="project-menu-error">{projectMenuError}</div> : null}
                  <button
                    className="project-menu-manage"
                    type="button"
                    onClick={() => {
                      setProjectMenuOpen(false)
                      onViewChange('projects')
                    }}
                  >
                    {t('管理全部项目')}
                  </button>
                </div>
              ) : null}
            </div>

            <button
              type="button"
              className="topbar-search command-trigger"
              onClick={openCommandPalette}
              aria-label={t('搜索或跳转，快捷键 Ctrl K')}
              aria-haspopup="dialog"
            >
              <Search size={16} />
              <span className="command-trigger-label">{t('搜索或跳转')}</span>
              <kbd>Ctrl K</kbd>
            </button>

            <div className="topbar-spacer" />

            <button
              type="button"
              className="topbar-status"
              onClick={() => onViewChange('settings')}
              title={t('模型配置')}
            >
              <span className={`status-dot ${modelTone}`} />
              {modelLabel}
            </button>
            <div className="topbar-env">
              <span className="env-dot" />
              {t('本地环境 · 工作空间数据')}
            </div>
            <button className="btn primary small" type="button" onClick={() => onViewChange('control')} title={t('打开总控')}>
              <Sparkles size={14} />
              {t('总控')}
            </button>
            <div className="avatar" title={t('本地工作空间')}>林墨</div>
          </header>

          <main
            id="workbench-main"
            tabIndex={-1}
            className={`content ${view === 'home' ? 'content-home' : ''} ${view === 'control' ? 'content-control' : ''} ${view === 'board' ? 'content-board' : ''} ${view === 'mcp' ? 'content-mcp' : ''} ${view === 'vault' ? 'content-vault' : ''} ${view === 'code' ? 'content-code' : ''} ${view === 'usage' ? 'content-usage' : ''}`}
            key={project?.id || 'no-project'}
          >
            {project ? (
              <div className={`control-persistent ${view === 'control' ? 'is-active' : 'is-hidden'}`}>
                <ControlPage
                  bootstrap={bootstrap}
                  active={view === 'control'}
                  onOpenSettings={() => onViewChange('settings')}
                  onRefresh={onRefreshBootstrap}
                  draftPrompt={controlDraft}
                />
              </div>
            ) : null}
            {view === 'control' && project ? null : content}
          </main>
        </div>
      </div>
      <CommandPalette
        open={commandOpen}
        commands={PALETTE_COMMANDS}
        onClose={closeCommandPalette}
        onNavigate={onViewChange}
        onSearch={onGlobalSearch}
      />
    </>
  )
}
