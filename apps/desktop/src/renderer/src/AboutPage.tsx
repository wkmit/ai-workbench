import { Check, Info } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { AppInfo } from '../../shared/types'

export default function AboutPage(): React.JSX.Element {
  const [info, setInfo] = useState<AppInfo | null>(null)

  useEffect(() => {
    window.workbench.app.info().then(setInfo).catch(() => undefined)
  }, [])

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">ABOUT</div>
          <h1>关于 AI 工作台</h1>
          <p className="subtle">本地优先的项目、需求、文档与 AI 协作工作台。</p>
        </div>
        <div className="head-actions">
          <span className="tag navy">v{info?.version || '—'}</span>
        </div>
      </div>

      <div className="about-layout">
        <section className="panel about-hero">
          <div className="about-logo">AI</div>
          <h2>AI 工作台</h2>
          <p>一套本地运行的产品交付工作台：项目、版本、需求、PRD、文档、技能、工作流、MCP、密码箱与 AI 总控。</p>
          <div className="about-version">版本 {info?.version || '加载中'}</div>
        </section>

        <section className="panel about-section">
          <div className="panel-heading compact">
            <div>
              <div className="eyebrow">RUNTIME</div>
              <h3>运行环境</h3>
            </div>
            <Info size={16} />
          </div>
          <div className="workspace-info-row"><span>产品名称</span><strong>{info?.name || 'AI Workbench'}</strong></div>
          <div className="workspace-info-row"><span>应用版本</span><strong>{info?.version || '—'}</strong></div>
          <div className="workspace-info-row"><span>Electron</span><strong>{info?.electron || '—'}</strong></div>
          <div className="workspace-info-row"><span>Node</span><strong>{info?.node || '—'}</strong></div>
          <div className="workspace-info-row"><span>平台</span><strong>{info?.platform || '—'} / {info?.arch || '—'}</strong></div>
        </section>

        <section className="panel about-section about-wide">
          <div className="panel-heading compact">
            <div>
              <div className="eyebrow">CURRENT CAPABILITIES</div>
              <h3>当前已实现能力</h3>
            </div>
            <Check size={16} />
          </div>
          <div className="about-grid">
            {[
              '本地工作空间与 SQLite',
              '项目、版本、需求、PRD、文档',
              '看板拖拽与主题管理',
              '总控三模式与工具调用',
              'P0 沙箱确认与计划硬限制',
              '模型流式、取消、用量与费用估算',
              '技能、工作流、MCP',
              '内置 SKILL 与 MCP 初始化',
              '知识库分块、检索与引用',
              '密码箱与环境加密',
              '全局搜索',
              'PRD 历史版本、对比与回滚',
              '项目导入导出与工作空间备份',
              '技能/工作流模板与定时触发',
              '密码箱审计与加密导入导出'
            ].map((item) => <span key={item}><Check size={13} /> {item}</span>)}
          </div>
        </section>
      </div>
    </>
  )
}
