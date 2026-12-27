import { Folder, FolderOpen, HardDrive, Plus, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react'
import type { RecentWorkspace } from '../../shared/types'

interface PendingInit {
  path: string
  reason: string
}

interface Props {
  recent: RecentWorkspace[]
  busy: boolean
  notice: string
  pendingInit: PendingInit | null
  onOpenExisting: () => void
  onNewWorkspace: () => void
  onOpenRecent: (workspacePath: string) => void
  onRefresh: () => void
  onInitialize: () => void
  onCancelInitialize: () => void
}

export default function WorkspacePicker({
  recent,
  busy,
  notice,
  pendingInit,
  onOpenExisting,
  onNewWorkspace,
  onOpenRecent,
  onRefresh,
  onInitialize,
  onCancelInitialize
}: Props): React.JSX.Element {
  return (
    <div className="workspace-page">
      <div className="workspace-glow" aria-hidden="true" />
      <header className="workspace-top">
        <div className="workspace-brand">
          <div className="brand-mark">AI</div>
          <div>
            <strong>AI 工作台</strong>
            <span>本地优先 · 开箱即用</span>
          </div>
        </div>
        <span className="workspace-version">PHASE 2</span>
      </header>

      <main className="workspace-main">
        <section className="workspace-intro">
          <div className="eyebrow">SELECT YOUR WORKSPACE</div>
          <h1>选择一个工作空间，<br />开始你的项目现场。</h1>
          <p>
            工作空间是一个本地文件夹。项目、需求、产出、会话、技能、工作流、环境和密码箱都会保存在这里。
            换一台机器或换一个目录时，整个工作空间可以一起带走。
          </p>
          <div className="workspace-rules">
            <span><HardDrive size={14} /> 本地目录</span>
            <span><ShieldCheck size={14} /> 不使用云同步目录</span>
            <span><Sparkles size={14} /> 新建工作空间从空项目开始</span>
          </div>
        </section>

        <section className="workspace-panel panel">
          <div className="workspace-panel-head">
            <div>
              <div className="eyebrow">OPEN WORKSPACE</div>
              <h2>打开工作空间</h2>
              <p>选择已有工作空间，或创建一个新的本地工作空间。</p>
            </div>
            <FolderOpen size={22} />
          </div>

          <div className="workspace-actions">
            <button className="btn primary workspace-main-action" type="button" disabled={busy} onClick={onOpenExisting}>
              <FolderOpen size={17} />
              打开已有工作空间
            </button>
            <button className="btn workspace-secondary-action" type="button" disabled={busy} onClick={onNewWorkspace}>
              <Plus size={17} />
              新建工作空间
            </button>
          </div>

          {notice ? <div className="workspace-notice" role="alert">{notice}</div> : null}

          {pendingInit ? (
            <div className="workspace-init">
              <div className="workspace-init-icon"><FolderOpen size={20} /></div>
              <div>
                <strong>需要初始化工作空间</strong>
                <p>{pendingInit.reason}</p>
                <code>{pendingInit.path}</code>
                <div className="workspace-init-actions">
                  <button className="btn primary small" type="button" disabled={busy} onClick={onInitialize}>
                    {busy ? <RefreshCw size={14} className="spin" /> : <Folder size={14} />}
                    初始化并打开
                  </button>
                  <button className="btn small" type="button" disabled={busy} onClick={onCancelInitialize}>取消</button>
                </div>
              </div>
            </div>
          ) : null}

          <div className="workspace-divider" />

          <div className="workspace-recent-head">
            <div>
              <h3>最近工作空间</h3>
              <span>{recent.length ? `${recent.length} 个本地工作空间` : '还没有打开过工作空间'}</span>
            </div>
            <button className="icon-btn" type="button" title="刷新" onClick={onRefresh}>
              <RefreshCw size={15} />
            </button>
          </div>

          <div className="workspace-recent-list">
            {recent.length === 0 ? (
              <div className="workspace-empty">
                <FolderOpen size={28} />
                <strong>还没有最近工作空间</strong>
                <span>点击上面的按钮，选择一个本地目录开始。</span>
              </div>
            ) : recent.map((item) => (
              <button
                className="workspace-recent-item"
                key={item.path}
                type="button"
                disabled={busy}
                onClick={() => onOpenRecent(item.path)}
              >
                <span className="workspace-recent-icon"><Folder size={18} /></span>
                <span className="workspace-recent-copy">
                  <strong>{item.name}</strong>
                  <small>{item.path}</small>
                </span>
                <span className="workspace-recent-meta">
                  <span>{item.projectCount} 个项目</span>
                  <small>{formatTime(item.lastOpenedAt)}</small>
                </span>
              </button>
            ))}
          </div>
        </section>
      </main>

      <footer className="workspace-footer">
        <span>数据默认只保存在本机</span>
        <span>API Key 不会以明文保存</span>
        <span>工作空间不放在云同步目录</span>
      </footer>
    </div>
  )
}

function formatTime(value: string): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(value))
  } catch {
    return ''
  }
}
