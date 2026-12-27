import { Check, Languages, Palette, Plus, RotateCcw, Save, Trash2 } from 'lucide-react'
import { useEffect, useState, type CSSProperties } from 'react'
import { normalizeHex, usePersonalization, type CustomTemplate, type Density, type DisplayFont } from './personalization'

interface SwatchStyle extends CSSProperties {
  '--swatch-accent'?: string
  '--swatch-deep'?: string
}

function TemplateSwatch({ base, accent }: { base: string; accent: string }): React.JSX.Element {
  return (
    <span className={`wb-template-swatch is-${base}`} style={{ '--swatch-accent': accent } as SwatchStyle} aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  )
}

export default function PersonalizationPanel(): React.JSX.Element {
  const {
    settings,
    builtinTemplates,
    activeBaseId,
    t,
    setLanguage,
    applyTemplate,
    updateStyle,
    createCustomTemplate,
    deleteCustomTemplate,
    resetStyle,
    saveLocale,
    deleteLocale
  } = usePersonalization()

  const [accentDraft, setAccentDraft] = useState(settings.accent)
  const [styleMessage, setStyleMessage] = useState('')
  const [templateName, setTemplateName] = useState('')
  const [templateDesc, setTemplateDesc] = useState('')
  const [localeName, setLocaleName] = useState('')
  const [localeCode, setLocaleCode] = useState('')
  const [localeJson, setLocaleJson] = useState('{\n  "总览": "Overview",\n  "看板": "Board"\n}')
  const [localeError, setLocaleError] = useState('')
  const [localeMessage, setLocaleMessage] = useState('')
  const [localeFormOpen, setLocaleFormOpen] = useState(false)

  useEffect(() => {
    setAccentDraft(settings.accent)
  }, [settings.accent])

  const activeBuiltin = builtinTemplates.find((template) => template.id === activeBaseId) || builtinTemplates[0]
  const activeCustom = settings.templateId.startsWith('custom:')
    ? settings.customTemplates.find((template) => `custom:${template.id}` === settings.templateId)
    : undefined
  const isModifiedBuiltin = !activeCustom && (
    settings.accent.toLowerCase() !== activeBuiltin.accent.toLowerCase()
    || settings.density !== activeBuiltin.density
    || settings.displayFont !== activeBuiltin.displayFont
    || settings.customCss.trim().length > 0
  )

  const changeAccent = (next: string): void => {
    setAccentDraft(next)
    const normalized = normalizeHex(next)
    if (normalized) updateStyle({ accent: normalized })
  }

  const selectTemplate = (id: string): void => {
    applyTemplate(id)
    setStyleMessage('')
  }

  const saveNewTemplate = (): void => {
    if (!templateName.trim()) {
      setStyleMessage(t('请填写模板名称'))
      return
    }
    createCustomTemplate(templateName, templateDesc)
    setTemplateName('')
    setTemplateDesc('')
    setStyleMessage(t('模板已保存并应用'))
  }

  const removeCustomTemplate = (template: CustomTemplate): void => {
    if (!window.confirm(t('删除自定义模板「{name}」？', { name: template.name }))) return
    deleteCustomTemplate(template.id)
    setStyleMessage('')
  }

  const saveLocalePack = (): void => {
    setLocaleError('')
    setLocaleMessage('')
    const code = localeCode.trim()
    const label = localeName.trim()
    if (!label || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(code) || code === 'zh-CN' || code === 'en-US') {
      setLocaleError(t('语言包需要一个名称、代码和有效 JSON 对象。'))
      return
    }
    try {
      const parsed: unknown = JSON.parse(localeJson)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      const strings = Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([, value]) => typeof value === 'string')) as Record<string, string>
      if (!Object.keys(strings).length) throw new Error('empty')
      saveLocale({ code, label, strings })
      setLanguage(code)
      setLocaleMessage(t('语言包已保存'))
      setLocaleFormOpen(false)
      setLocaleName('')
      setLocaleCode('')
    } catch {
      setLocaleError(t('语言包需要一个名称、代码和有效 JSON 对象。'))
    }
  }

  return (
    <div className="wb-personalization">
      <section className="wb-personalization-banner">
        <div className="wb-personalization-banner-mark"><Palette size={20} /></div>
        <div>
          <div className="eyebrow">PERSONALIZATION · LOCAL ONLY</div>
          <h2>{t('把界面调成你的工作方式')}</h2>
          <p>{t('界面语言、样式变量与内置前端模板')} · {t('外观与语言设置保存在本机浏览器存储中。')}</p>
        </div>
        <button className="btn tiny" type="button" onClick={() => {
          resetStyle()
          setStyleMessage(t('默认样式已恢复。语言、自定义语言包和已保存的模板不受影响。'))
        }}>
          <RotateCcw size={13} /> {t('恢复默认样式')}
        </button>
      </section>

      <section className="settings-card panel wb-personal-card">
        <div className="settings-card-head">
          <div>
            <div className="eyebrow"><Languages size={13} /> LANGUAGE</div>
            <h2>{t('界面语言')}</h2>
            <p>{t('选一套界面语言。它会影响工作台外壳、总览、命令面板、新人指引和本页；旧业务页面保留原文，可用自定义语言包逐步补齐。')}</p>
          </div>
          <span className="tag navy">{t('当前语言')}</span>
        </div>
        <div className="wb-language-row">
          <label className="wb-field">
            <span>{t('界面语言')}</span>
            <select value={settings.language} onChange={(event) => setLanguage(event.target.value)} aria-label={t('界面语言')}>
              <option value="zh-CN">简体中文</option>
              <option value="en-US">{t('English (Preview)')}</option>
              {settings.customLocales.map((locale) => (
                <option key={locale.code} value={locale.code}>{locale.label} ({locale.code})</option>
              ))}
            </select>
          </label>
          <div className="wb-language-note">
            <strong>{settings.language === 'zh-CN' ? '简体中文' : settings.language === 'en-US' ? 'English (Preview)' : settings.customLocales.find((item) => item.code === settings.language)?.label || settings.language}</strong>
            <span>{t('中文与 English 可即时切换，新页面会记住你的选择。')}</span>
          </div>
        </div>

        <div className="wb-locale-head">
          <div>
            <strong>{t('自定义语言包')}</strong>
            <small>{t('词条请使用「中文原文」作为键。示例：{example}', { example: '{ "总览": "Overview", "看板": "Board" }' })}</small>
          </div>
          <button className="btn tiny" type="button" onClick={() => { setLocaleFormOpen((open) => !open); setLocaleError(''); setLocaleMessage('') }}>
            <Plus size={13} /> {t('添加语言包')}
          </button>
        </div>
        {localeMessage ? <div className="wb-inline-message is-success"><Check size={14} /> {localeMessage}</div> : null}

        {settings.customLocales.length ? (
          <div className="wb-locale-list">
            {settings.customLocales.map((locale) => (
              <div className="wb-locale-item" key={locale.code}>
                <span>
                  <strong>{locale.label}</strong>
                  <small>{locale.code} · {Object.keys(locale.strings).length} strings</small>
                </span>
                <button className="btn tiny" type="button" onClick={() => setLanguage(locale.code)} disabled={settings.language === locale.code}>
                  {settings.language === locale.code ? t('当前使用') : t('应用模板')}
                </button>
                <button className="btn tiny danger" type="button" onClick={() => deleteLocale(locale.code)} aria-label={`${t('删除')} ${locale.label}`}>
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {localeFormOpen ? (
          <div className="wb-locale-form">
            <div className="wb-field-grid">
              <label className="wb-field">
                <span>{t('语言名称')}</span>
                <input value={localeName} onChange={(event) => setLocaleName(event.target.value)} placeholder="日本語" />
              </label>
              <label className="wb-field">
                <span>{t('语言代码')}</span>
                <input value={localeCode} onChange={(event) => setLocaleCode(event.target.value)} placeholder="ja-JP" />
              </label>
            </div>
            <label className="wb-field">
              <span>{t('词条 JSON（中文原文 → 译文）')}</span>
              <textarea value={localeJson} onChange={(event) => setLocaleJson(event.target.value)} rows={7} spellCheck={false} />
            </label>
            {localeError ? <div className="wb-inline-message is-error" role="alert">{localeError}</div> : null}
            <div className="wb-form-actions">
              <button className="btn primary small" type="button" onClick={saveLocalePack}><Save size={13} /> {t('保存语言包')}</button>
              <button className="btn small" type="button" onClick={() => { setLocaleFormOpen(false); setLocaleError('') }}>{t('取消')}</button>
            </div>
          </div>
        ) : null}
      </section>

      <section className="settings-card panel wb-personal-card">
        <div className="settings-card-head">
          <div>
            <div className="eyebrow">FRONTEND TEMPLATES</div>
            <h2>{t('前端模板')}</h2>
            <p>{t('选一个起点。模板会保存语言之外的全部界面样式；切换后立即生效。')}</p>
          </div>
          <span className={`tag ${isModifiedBuiltin || activeCustom ? 'orange' : 'green'}`}>
            {activeCustom ? activeCustom.name : t(activeBuiltin.name)} · {isModifiedBuiltin ? t('已微调') : t('当前使用')}
          </span>
        </div>

        <div className="wb-template-subhead"><span>{t('内置模板')}</span><i>{builtinTemplates.length}</i></div>
        <div className="wb-template-grid">
          {builtinTemplates.map((template) => {
            const active = settings.templateId === template.id
            return (
              <button
                key={template.id}
                type="button"
                className={`wb-template-card ${active ? 'is-active' : ''}`}
                onClick={() => selectTemplate(template.id)}
                aria-pressed={active}
              >
                <TemplateSwatch base={template.id} accent={template.accent} />
                <span className="wb-template-copy">
                  <strong>{t(template.name)}</strong>
                  <small>{t(template.description)}</small>
                </span>
                <span className="wb-template-state">{active ? <><Check size={12} /> {t('当前使用')}</> : t('应用模板')}</span>
              </button>
            )
          })}
        </div>

        {settings.customTemplates.length ? (
          <>
            <div className="wb-template-subhead"><span>{t('我的模板')}</span><i>{settings.customTemplates.length}</i></div>
            <div className="wb-template-grid">
              {settings.customTemplates.map((template) => {
                const active = settings.templateId === `custom:${template.id}`
                return (
                  <div key={template.id} className={`wb-custom-template ${active ? 'is-active' : ''}`}>
                    <button type="button" className="wb-custom-template-main" onClick={() => selectTemplate(`custom:${template.id}`)} aria-pressed={active}>
                      <TemplateSwatch base={template.base} accent={template.accent} />
                      <span className="wb-template-copy">
                        <strong>{template.name}</strong>
                        <small>{template.description || t('将当前模板保存为可复用的前端模板')}</small>
                      </span>
                      <span className="wb-template-state">{active ? <><Check size={12} /> {t('当前使用')}</> : t('应用模板')}</span>
                    </button>
                    <button type="button" className="wb-template-delete" onClick={() => removeCustomTemplate(template)} aria-label={`${t('删除')} ${template.name}`} title={t('删除')}>
                      <Trash2 size={14} />
                    </button>
                  </div>
                )
              })}
            </div>
          </>
        ) : null}

        <div className="wb-style-divider" />
        <div className="wb-style-head">
          <div>
            <h3>{t('样式微调')}</h3>
            <p>{t('这些调整会立即应用。当前是内置模板时，修改会作为临时覆盖保留，不会改写内置模板。')}</p>
          </div>
        </div>

        <div className="wb-style-grid">
          <div className="wb-field wb-accent-field">
            <span>{t('强调色')}</span>
            <div className="wb-color-control">
              <input type="color" aria-label={t('强调色')} value={normalizeHex(accentDraft) || activeBuiltin.accent} onChange={(event) => changeAccent(event.target.value)} />
              <input
                value={accentDraft}
                aria-label={`${t('强调色')} HEX`}
                onChange={(event) => changeAccent(event.target.value)}
                onBlur={() => { if (!normalizeHex(accentDraft)) setAccentDraft(settings.accent) }}
                spellCheck={false}
              />
            </div>
          </div>
          <label className="wb-field">
            <span>{t('信息密度')}</span>
            <select value={settings.density} onChange={(event) => updateStyle({ density: event.target.value as Density })}>
              <option value="comfortable">{t('舒适')}</option>
              <option value="compact">{t('紧凑')}</option>
            </select>
          </label>
          <label className="wb-field">
            <span>{t('标题字体')}</span>
            <select value={settings.displayFont} onChange={(event) => updateStyle({ displayFont: event.target.value as DisplayFont })}>
              <option value="sans">{t('现代无衬线')}</option>
              <option value="serif">{t('衬线编辑')}</option>
              <option value="mono">{t('等宽终端')}</option>
            </select>
          </label>
          <label className="wb-field wb-css-field">
            <span>{t('自定义 CSS')} <small>{t('CSS 变量示例：{example}', { example: ':root { --signal: #55aaff; }' })}</small></span>
            <textarea
              value={settings.customCss}
              onChange={(event) => updateStyle({ customCss: event.target.value })}
              placeholder={'.overview-hero { border-radius: 28px; }'}
              rows={5}
              spellCheck={false}
              maxLength={12000}
            />
            <small className="wb-css-hint">{t('只接受 CSS，不会执行 JavaScript。可用于覆盖变量、圆角、阴影等细节。')} {settings.customCss.length}/12000</small>
          </label>
        </div>

        <div className="wb-save-template">
          <div>
            <strong>{t('保存为新模板')}</strong>
            <p>{t('保存后会选中这个自定义模板，之后的微调会同步保存。')}</p>
          </div>
          <div className="wb-save-template-fields">
            <input value={templateName} onChange={(event) => setTemplateName(event.target.value)} placeholder={t('模板名称')} aria-label={t('模板名称')} />
            <input value={templateDesc} onChange={(event) => setTemplateDesc(event.target.value)} placeholder={t('模板说明')} aria-label={t('模板说明')} />
            <button className="btn primary small" type="button" onClick={saveNewTemplate}><Save size={13} /> {t('保存为新模板')}</button>
          </div>
        </div>
        {styleMessage ? <div className="wb-inline-message is-success" role="status"><Check size={14} /> {styleMessage}</div> : null}
        <p className="wb-personal-foot">{t('样式只影响工作台界面，不改变项目数据、文档导出或原型内容。切换到其它工作空间后仍然生效。')}</p>
      </section>
    </div>
  )
}
