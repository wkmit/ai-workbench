import {
  ArrowLeft,
  ArrowRight,
  BookOpenCheck,
  Check,
  ClipboardList,
  HardDrive,
  Layers,
  LayoutDashboard,
  ListChecks,
  Palette,
  Search,
  ShieldCheck,
  Sparkles,
  X
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { usePersonalization } from './personalization'

interface Props {
  open: boolean
  workspaceName: string
  hasProject: boolean
  onClose: () => void
  onPrimary: (view: 'home' | 'projects') => void
}

const TOTAL_STEPS = 5

export default function OnboardingGuide({ open, workspaceName, hasProject, onClose, onPrimary }: Props): React.JSX.Element | null {
  const { t } = usePersonalization()
  const [step, setStep] = useState(0)
  const panelRef = useRef<HTMLElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useEffect(() => {
    if (!open) return
    setStep(0)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const frame = window.requestAnimationFrame(() => panelRef.current?.focus())
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeRef.current()
        return
      }
      if (event.key !== 'Tab' || !panelRef.current) return
      const focusable = Array.from(panelRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )).filter((element) => element.offsetParent !== null)
      if (!focusable.length) {
        event.preventDefault()
        panelRef.current.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (event.shiftKey && (active === first || !panelRef.current.contains(active))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || !panelRef.current.contains(active))) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.cancelAnimationFrame(frame)
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (!open) return null

  const isLast = step === TOTAL_STEPS - 1
  const finish = (): void => {
    onPrimary(hasProject ? 'home' : 'projects')
  }

  return (
    <div className="onboarding-layer" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <section ref={panelRef} className="onboarding-panel" role="dialog" aria-modal="true" aria-labelledby="onboarding-title" tabIndex={-1}>
        <header className="onboarding-head">
          <div className="onboarding-brand">
            <span className="onboarding-mark" aria-hidden="true">AI</span>
            <div>
              <span>{t('控制台新人指引')}</span>
              <strong>{t('工作空间：{name}', { name: workspaceName })}</strong>
            </div>
          </div>
          <button type="button" className="onboarding-close" onClick={onClose} aria-label={t('关闭新人指引')} title={t('关闭新人指引')}><X size={17} /></button>
        </header>

        <div className="onboarding-progress" role="group" aria-label={t('引导进度')}>
          {Array.from({ length: TOTAL_STEPS }, (_, index) => (
            <button
              key={index}
              type="button"
              className={`${index === step ? 'is-current' : ''} ${index < step ? 'is-done' : ''}`.trim()}
              onClick={() => setStep(index)}
              aria-label={t('第 {current} 步，共 {total} 步', { current: index + 1, total: TOTAL_STEPS })}
              aria-current={index === step ? 'step' : undefined}
            >
              <span>{index < step ? <Check size={11} /> : String(index + 1).padStart(2, '0')}</span>
            </button>
          ))}
        </div>

        <div className="onboarding-body">
          {step === 0 ? (
            <div className="onboarding-step onboarding-welcome">
              <div className="onboarding-step-icon"><Sparkles size={20} /></div>
              <span className="onboarding-overline">{t('第一步，从这里开始')}</span>
              <h2 id="onboarding-title">{t('欢迎来到 AI 工作台')}</h2>
              <p className="onboarding-lede">{t('这是一个本地优先的项目交付工作台。它把需求、设计、原型、PRD 和 AI 总控收在一个工作空间里，让你看清下一步，再把事情推进到交付。')}</p>
              <div className="onboarding-value-grid">
                <div><span><HardDrive size={17} /></span><strong>{t('数据只保存在本机')}</strong><p>{t('所有内容都在本地工作空间，不需要云端账号。')}</p></div>
                <div><span><ShieldCheck size={17} /></span><strong>{t('人做判断，AI 做执行')}</strong><p>{t('总控可以生成数据、整理草稿和回答项目问题；发送前由你确认。')}</p></div>
                <div><span><Layers size={17} /></span><strong>{t('交付链路清晰可见')}</strong><p>{t('从需求澄清到交付确认，每一步都有落点。')}</p></div>
              </div>
            </div>
          ) : null}

          {step === 1 ? (
            <div className="onboarding-step">
              <div className="onboarding-step-icon"><LayoutDashboard size={20} /></div>
              <span className="onboarding-overline">01 · {t('总览首屏')}</span>
              <h2 id="onboarding-title">{t('先看总览，再决定下一步')}</h2>
              <p className="onboarding-lede">{t('打开后先看三处：左侧导航按工作台、项目资产、智能引擎和工具与系统分组；顶栏的「搜索或跳转」可以按 Ctrl K 呼出；总览首屏会直接告诉你当前版本最值得做的一件事。')}</p>
              <div className="onboarding-explore">
                <div className="onboarding-mini-nav" aria-hidden="true">
                  <div className="onboarding-mini-brand"><i>AI</i><span>AI 工作台</span></div>
                  <small>{t('工作台')}</small>
                  <strong className="is-active"><LayoutDashboard size={13} />{t('总览')}</strong>
                  <span><Sparkles size={13} />{t('总控')}</span>
                  <span><ListChecks size={13} />{t('看板')}</span>
                  <small>{t('项目资产')}</small>
                  <span><ClipboardList size={13} />{t('需求')}</span>
                  <span>{t('项目文档')}</span>
                  <span>{t('操作手册')}</span>
                </div>
                <div className="onboarding-explore-notes">
                  <div><span><LayoutDashboard size={16} /></span><div><strong>{t('左侧导航')}</strong><p>{t('按任务而不是按模块分组，常用功能在第一屏。')}</p></div></div>
                  <div><span><Search size={16} /></span><div><strong>{t('命令面板')}</strong><p>{t('按 Ctrl K：输入页面名直接跳转，输入关键词则搜索全部项目内容。')}</p></div></div>
                  <div><span><Sparkles size={16} /></span><div><strong>{t('总览首屏')}</strong><p>{t('显示当前版本、最高优先级任务和可点击的交付链路。')}</p></div></div>
                </div>
              </div>
            </div>
          ) : null}

          {step === 2 ? (
            <div className="onboarding-step">
              <div className="onboarding-step-icon"><Layers size={20} /></div>
              <span className="onboarding-overline">02 · {t('交付链路')}</span>
              <h2 id="onboarding-title">{t('把需求走成一条交付链路')}</h2>
              <p className="onboarding-lede">{t('从总览出发，按这条路径使用工作台。每个阶段都可以从交付链路或左侧导航进入，完成后再回到总览看下一步。')}</p>
              <div className="onboarding-path">
                <div><span>01</span><ClipboardList size={17} /><strong>{t('需求与设计')}</strong><p>{t('录入需求、拆解需求点，确认范围、流程与规则。')}</p></div>
                <ArrowRight size={15} aria-hidden="true" />
                <div><span>02</span><Layers size={17} /><strong>{t('原型与产物')}</strong><p>{t('生成可交互原型，再用 BRP、PRD 与项目文档对齐交付。')}</p></div>
                <ArrowRight size={15} aria-hidden="true" />
                <div className="is-manual"><span>03</span><BookOpenCheck size={17} /><strong>{t('面向业务用户的手册')}</strong><p>{t('「项目资产 → 操作手册」是项目产物，按版本生成，给当前项目的业务用户使用，不是工作台系统说明。')}</p></div>
              </div>
            </div>
          ) : null}

          {step === 3 ? (
            <div className="onboarding-step">
              <div className="onboarding-step-icon"><Palette size={20} /></div>
              <span className="onboarding-overline">03 · {t('个性化')}</span>
              <h2 id="onboarding-title">{t('把界面调成你的工作方式')}</h2>
              <p className="onboarding-lede">{t('打开「设置 → 个性化」，可以切换界面语言、强调色、信息密度、标题字体，也可以从内置前端模板开始并保存自己的模板。')}</p>
              <div className="onboarding-customize">
                <div className="onboarding-template-strip" aria-hidden="true">
                  <div className="is-signal"><i /><span>{t('信号台')}</span><small>{t('内置前端模板')}</small></div>
                  <div className="is-daylight"><i /><span>{t('浅色')}</span><small>{t('内置前端模板')}</small></div>
                  <div className="is-editorial"><i /><span>{t('编辑台')}</span><small>{t('内置前端模板')}</small></div>
                  <div className="is-blueprint"><i /><span>{t('蓝图')}</span><small>{t('内置前端模板')}</small></div>
                </div>
                <div className="onboarding-customize-notes">
                  <p><strong>{t('界面语言')}</strong><span>{t('中文与 English 可即时切换，新页面会记住你的选择。')}</span></p>
                  <p><strong>{t('内置前端模板')}</strong><span>{t('信号台、浅色、编辑台、蓝图四套模板，随时可以换一种界面气质。')}</span></p>
                  <p><strong>{t('自定义样式')}</strong><span>{t('调强调色、字体与 CSS，并保存成自己的模板。')}</span></p>
                </div>
              </div>
            </div>
          ) : null}

          {step === 4 ? (
            <div className="onboarding-step onboarding-finish">
              <div className="onboarding-step-icon"><Check size={21} /></div>
              <span className="onboarding-overline">04 · {t('开始使用')}</span>
              <h2 id="onboarding-title">{t('你已经准备好开始了')}</h2>
              <p className="onboarding-lede">{t('建议先从总览看一看当前项目的下一步；如果是新工作空间，也可以先去项目页创建第一个项目。')}</p>
              <div className="onboarding-finish-card">
                <div><span className="onboarding-finish-dot" /><strong>{workspaceName}</strong></div>
                <p>{hasProject ? t('进入总览') : t('去项目页新建项目')}</p>
                <span>{hasProject ? t('下一步') : t('项目')}</span>
              </div>
            </div>
          ) : null}
        </div>

        <footer className="onboarding-foot">
          <span className="onboarding-step-count">{t('第 {current} 步，共 {total} 步', { current: step + 1, total: TOTAL_STEPS })}</span>
          <div className="onboarding-foot-actions">
            <button type="button" className="onboarding-skip" onClick={onClose}>{t('跳过指引')}</button>
            {step > 0 ? (
              <button type="button" className="btn small" onClick={() => setStep((current) => Math.max(0, current - 1))}><ArrowLeft size={14} /> {t('上一步')}</button>
            ) : null}
            {!isLast ? (
              <button type="button" className="btn primary small" onClick={() => setStep((current) => Math.min(TOTAL_STEPS - 1, current + 1))}>{t('下一步')} <ArrowRight size={14} /></button>
            ) : (
              <button type="button" className="btn primary small" onClick={finish}>{hasProject ? t('完成并进入总览') : t('去项目页新建项目')} <ArrowRight size={14} /></button>
            )}
          </div>
        </footer>
      </section>
    </div>
  )
}
