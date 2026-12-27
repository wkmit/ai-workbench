import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { EN_TRANSLATIONS } from './translations'

export type TemplateBaseId = 'signal-desk' | 'daylight' | 'editorial' | 'blueprint'
export type Density = 'comfortable' | 'compact'
export type DisplayFont = 'sans' | 'serif' | 'mono'

export interface BuiltinTemplate {
  id: TemplateBaseId
  name: string
  description: string
  accent: string
  deep: string
  paper: string
  density: Density
  displayFont: DisplayFont
}

export interface CustomTemplate {
  id: string
  name: string
  description: string
  base: TemplateBaseId
  accent: string
  density: Density
  displayFont: DisplayFont
  customCss: string
  createdAt: string
}

export interface CustomLocale {
  code: string
  label: string
  strings: Record<string, string>
}

export interface PersonalizationSettings {
  version: 1
  language: string
  templateId: string
  accent: string
  density: Density
  displayFont: DisplayFont
  customCss: string
  customTemplates: CustomTemplate[]
  customLocales: CustomLocale[]
}

export interface PersonalizationApi {
  settings: PersonalizationSettings
  builtinTemplates: BuiltinTemplate[]
  activeBaseId: TemplateBaseId
  t: (source: string, vars?: Record<string, string | number>) => string
  setLanguage: (language: string) => void
  applyTemplate: (id: string) => void
  updateStyle: (patch: Partial<Pick<PersonalizationSettings, 'accent' | 'density' | 'displayFont' | 'customCss'>>) => void
  createCustomTemplate: (name: string, description: string) => string
  deleteCustomTemplate: (id: string) => void
  resetStyle: () => void
  saveLocale: (locale: CustomLocale) => void
  deleteLocale: (code: string) => void
}

export const BUILTIN_TEMPLATES: BuiltinTemplate[] = [
  {
    id: 'signal-desk',
    name: '信号台',
    description: '石墨网格、信号橙与奶油白大标题，适合长时间推进项目。',
    accent: '#ff7a2f',
    deep: '#c25014',
    paper: '#eef0f3',
    density: 'comfortable',
    displayFont: 'sans'
  },
  {
    id: 'daylight',
    name: '浅色',
    description: '明亮清爽的白底界面、石墨文字与信号橙，适合白天和强光环境。',
    accent: '#ff7a2f',
    deep: '#c25014',
    paper: '#f2f5f8',
    density: 'comfortable',
    displayFont: 'sans'
  },
  {
    id: 'editorial',
    name: '编辑台',
    description: '暖纸底色、衬线标题与朱砂强调，像一本编辑部工作手册。',
    accent: '#e05a3f',
    deep: '#a33422',
    paper: '#f4efe4',
    density: 'comfortable',
    displayFont: 'serif'
  },
  {
    id: 'blueprint',
    name: '蓝图',
    description: '深蓝图框、电光蓝强调与紧凑密度，适合信息密集的评审场景。',
    accent: '#55aaff',
    deep: '#1b63b8',
    paper: '#eaf0f8',
    density: 'compact',
    displayFont: 'sans'
  }
]

export const DISPLAY_FONT_STACKS: Record<DisplayFont, string> = {
  sans: '"Bahnschrift", "Noto Sans SC", "Microsoft YaHei UI", "PingFang SC", sans-serif',
  serif: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", Georgia, serif',
  mono: '"Cascadia Code", "JetBrains Mono", "Noto Sans SC", Consolas, monospace'
}

const STORAGE_KEY = 'ai-workbench.personalization.v1'
const DEFAULT_TEMPLATE = BUILTIN_TEMPLATES[0]
const DEFAULT_SETTINGS: PersonalizationSettings = {
  version: 1,
  language: 'zh-CN',
  templateId: DEFAULT_TEMPLATE.id,
  accent: DEFAULT_TEMPLATE.accent,
  density: DEFAULT_TEMPLATE.density,
  displayFont: DEFAULT_TEMPLATE.displayFont,
  customCss: '',
  customTemplates: [],
  customLocales: []
}

export function normalizeHex(value: string): string | null {
  const raw = value.trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(raw)) {
    return '#' + raw.split('').map((part) => part + part).join('').toLowerCase()
  }
  if (/^[0-9a-f]{6}$/i.test(raw)) return '#' + raw.toLowerCase()
  return null
}

function hexToRgb(hex: string): [number, number, number] {
  const value = (normalizeHex(hex) || '#ff7a2f').slice(1)
  return [0, 2, 4].map((index) => parseInt(value.slice(index, index + 2), 16)) as [number, number, number]
}

function rgbToHex(rgb: [number, number, number]): string {
  return '#' + rgb.map((value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')).join('')
}

function mixRgb(a: [number, number, number], b: [number, number, number], amount: number): [number, number, number] {
  return a.map((value, index) => value + (b[index] - value) * amount) as [number, number, number]
}

function lighten(hex: string, amount: number): string {
  return rgbToHex(mixRgb(hexToRgb(hex), [255, 255, 255], amount))
}

function darken(hex: string, amount: number): string {
  return rgbToHex(mixRgb(hexToRgb(hex), [0, 0, 0], amount))
}

function luminance(hex: string): number {
  const channels = hexToRgb(hex).map((value) => {
    const channel = value / 255
    return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4)
  })
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
}

function contrastOnWhite(hex: string): number {
  return 1.05 / (luminance(hex) + 0.05)
}

function ensureReadableDeep(hex: string): string {
  let current = hex
  let steps = 0
  while (contrastOnWhite(current) < 4.5 && steps < 28) {
    current = darken(current, 0.035)
    steps += 1
  }
  return current
}

interface DerivedPalette {
  signal: string
  deep: string
  soft: string
  line: string
  wash: string
  deepHover: string
  rgb: string
  deepRgb: string
  softRgb: string
}

export function derivePalette(accent: string, explicitDeep?: string): DerivedPalette {
  const signal = normalizeHex(accent) || DEFAULT_TEMPLATE.accent
  const deep = normalizeHex(explicitDeep || '') || ensureReadableDeep(signal)
  const soft = lighten(signal, 0.18)
  const line = lighten(signal, 0.58)
  const wash = lighten(signal, 0.9)
  const deepHover = darken(deep, 0.09)
  return {
    signal,
    deep,
    soft,
    line,
    wash,
    deepHover,
    rgb: hexToRgb(signal).join(', '),
    deepRgb: hexToRgb(deep).join(', '),
    softRgb: hexToRgb(soft).join(', ')
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function readCustomTemplates(value: unknown): CustomTemplate[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const item = asRecord(entry)
    if (!item || typeof item.id !== 'string' || typeof item.name !== 'string') return []
    const base = item.base === 'daylight' || item.base === 'editorial' || item.base === 'blueprint' ? item.base : 'signal-desk'
    const accent = normalizeHex(typeof item.accent === 'string' ? item.accent : '') || BUILTIN_TEMPLATES.find((template) => template.id === base)?.accent || DEFAULT_TEMPLATE.accent
    const density: Density = item.density === 'compact' ? 'compact' : 'comfortable'
    const displayFont: DisplayFont = item.displayFont === 'serif' || item.displayFont === 'mono' ? item.displayFont : 'sans'
    return [{
      id: item.id,
      name: item.name,
      description: typeof item.description === 'string' ? item.description : '',
      base,
      accent,
      density,
      displayFont,
      customCss: typeof item.customCss === 'string' ? item.customCss.slice(0, 12000) : '',
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : ''
    }]
  })
}

function readCustomLocales(value: unknown): CustomLocale[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const item = asRecord(entry)
    if (!item || typeof item.code !== 'string' || typeof item.label !== 'string') return []
    const stringsRaw = asRecord(item.strings)
    const strings = stringsRaw
      ? Object.fromEntries(Object.entries(stringsRaw).filter(([, text]) => typeof text === 'string')) as Record<string, string>
      : {}
    return [{ code: item.code, label: item.label, strings }]
  })
}

function loadSettings(): PersonalizationSettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_SETTINGS
    const parsed = asRecord(JSON.parse(raw))
    if (!parsed) return DEFAULT_SETTINGS
    const customTemplates = readCustomTemplates(parsed.customTemplates)
    let templateId = typeof parsed.templateId === 'string' ? parsed.templateId : DEFAULT_TEMPLATE.id
    if (!BUILTIN_TEMPLATES.some((item) => item.id === templateId) && !customTemplates.some((item) => `custom:${item.id}` === templateId)) {
      templateId = DEFAULT_TEMPLATE.id
    }
    const builtin = BUILTIN_TEMPLATES.find((item) => item.id === templateId) || DEFAULT_TEMPLATE
    return {
      version: 1,
      language: typeof parsed.language === 'string' ? parsed.language : 'zh-CN',
      templateId,
      accent: normalizeHex(typeof parsed.accent === 'string' ? parsed.accent : '') || builtin.accent,
      density: parsed.density === 'compact' ? 'compact' : parsed.density === 'comfortable' ? 'comfortable' : builtin.density,
      displayFont: parsed.displayFont === 'sans' || parsed.displayFont === 'serif' || parsed.displayFont === 'mono'
        ? parsed.displayFont
        : builtin.displayFont,
      customCss: typeof parsed.customCss === 'string' ? parsed.customCss.slice(0, 12000) : '',
      customTemplates,
      customLocales: readCustomLocales(parsed.customLocales)
    }
  } catch {
    return DEFAULT_SETTINGS
  }
}

function getBaseTemplate(settings: PersonalizationSettings): BuiltinTemplate {
  if (settings.templateId.startsWith('custom:')) {
    const custom = settings.customTemplates.find((item) => `custom:${item.id}` === settings.templateId)
    if (custom) return BUILTIN_TEMPLATES.find((item) => item.id === custom.base) || DEFAULT_TEMPLATE
  }
  return BUILTIN_TEMPLATES.find((item) => item.id === settings.templateId) || DEFAULT_TEMPLATE
}

export function applyAppearance(settings: PersonalizationSettings): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const builtin = getBaseTemplate(settings)
  const accent = normalizeHex(settings.accent) || builtin.accent
  const sameAsBuiltin = accent === builtin.accent
  const palette = derivePalette(accent, sameAsBuiltin ? builtin.deep : undefined)

  root.dataset.wbTemplate = builtin.id
  root.dataset.wbDensity = settings.density
  root.dataset.wbFont = settings.displayFont

  const vars: Record<string, string> = {
    '--signal': palette.signal,
    '--signal-rgb': palette.rgb,
    '--signal-soft': palette.soft,
    '--signal-light-rgb': palette.softRgb,
    '--signal-deep': palette.deep,
    '--signal-deep-rgb': palette.deepRgb,
    '--signal-line': palette.line,
    '--signal-wash': palette.wash,
    '--teal': palette.deep,
    '--teal-hover': palette.deepHover,
    '--teal-soft': palette.wash,
    '--teal-line': palette.line,
    '--bg': builtin.paper,
    '--paper': builtin.paper,
    '--font-display': DISPLAY_FONT_STACKS[settings.displayFont]
  }
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value)
}

const PersonalizationContext = createContext<PersonalizationApi | null>(null)

export function PersonalizationProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [settings, setSettings] = useState<PersonalizationSettings>(loadSettings)

  useLayoutEffect(() => {
    applyAppearance(settings)
  }, [settings])

  useLayoutEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
    } catch {
      // Preferences are optional; the workbench still runs with in-memory settings.
    }
  }, [settings])

  const t = useCallback((source: string, vars?: Record<string, string | number>): string => {
    const locale = settings.customLocales.find((item) => item.code === settings.language)
    const translated = locale && Object.prototype.hasOwnProperty.call(locale.strings, source)
      ? locale.strings[source]
      : settings.language === 'en-US'
        ? EN_TRANSLATIONS[source] || source
        : source
    if (!vars) return translated
    return translated.replace(/\{(\w+)\}/g, (match, key: string) => key in vars ? String(vars[key]) : match)
  }, [settings.language, settings.customLocales])

  const setLanguage = useCallback((language: string): void => {
    setSettings((current) => ({ ...current, language }))
  }, [])

  const applyTemplate = useCallback((id: string): void => {
    setSettings((current) => {
      const custom = current.customTemplates.find((item) => `custom:${item.id}` === id)
      if (custom) {
        return { ...current, templateId: id, accent: custom.accent, density: custom.density, displayFont: custom.displayFont, customCss: custom.customCss }
      }
      const builtin = BUILTIN_TEMPLATES.find((item) => item.id === id)
      if (!builtin) return current
      return { ...current, templateId: builtin.id, accent: builtin.accent, density: builtin.density, displayFont: builtin.displayFont, customCss: '' }
    })
  }, [])

  const updateStyle = useCallback((patch: Partial<Pick<PersonalizationSettings, 'accent' | 'density' | 'displayFont' | 'customCss'>>): void => {
    setSettings((current) => {
      const next: PersonalizationSettings = { ...current, ...patch }
      if (next.customCss.length > 12000) next.customCss = next.customCss.slice(0, 12000)
      if (patch.accent) next.accent = normalizeHex(patch.accent) || current.accent
      if (current.templateId.startsWith('custom:')) {
        const activeId = current.templateId.slice('custom:'.length)
        next.customTemplates = current.customTemplates.map((item) => item.id === activeId
          ? { ...item, accent: next.accent, density: next.density, displayFont: next.displayFont, customCss: next.customCss }
          : item)
      }
      return next
    })
  }, [])

  const createCustomTemplate = useCallback((name: string, description: string): string => {
    const id = `mine-${Date.now().toString(36)}-${Math.floor(Math.random() * 900 + 100)}`
    setSettings((current) => {
      const base = getBaseTemplate(current)
      const trimmedName = name.trim()
      const entry: CustomTemplate = {
        id,
        name: trimmedName || `我的模板 ${current.customTemplates.length + 1}`,
        description: description.trim(),
        base: base.id,
        accent: current.accent,
        density: current.density,
        displayFont: current.displayFont,
        customCss: current.customCss,
        createdAt: new Date().toISOString()
      }
      return { ...current, templateId: `custom:${id}`, customTemplates: [...current.customTemplates, entry] }
    })
    return id
  }, [])

  const deleteCustomTemplate = useCallback((id: string): void => {
    setSettings((current) => {
      const customTemplates = current.customTemplates.filter((item) => item.id !== id)
      if (current.templateId !== `custom:${id}`) return { ...current, customTemplates }
      return {
        ...current,
        customTemplates,
        templateId: DEFAULT_TEMPLATE.id,
        accent: DEFAULT_TEMPLATE.accent,
        density: DEFAULT_TEMPLATE.density,
        displayFont: DEFAULT_TEMPLATE.displayFont,
        customCss: ''
      }
    })
  }, [])

  const resetStyle = useCallback((): void => {
    setSettings((current) => ({
      ...current,
      templateId: DEFAULT_TEMPLATE.id,
      accent: DEFAULT_TEMPLATE.accent,
      density: DEFAULT_TEMPLATE.density,
      displayFont: DEFAULT_TEMPLATE.displayFont,
      customCss: ''
    }))
  }, [])

  const saveLocale = useCallback((locale: CustomLocale): void => {
    setSettings((current) => {
      const code = locale.code.trim()
      if (!code || code === 'zh-CN' || code === 'en-US') return current
      const exists = current.customLocales.some((item) => item.code === code)
      return {
        ...current,
        customLocales: exists
          ? current.customLocales.map((item) => item.code === code ? { ...locale, code } : item)
          : [...current.customLocales, { ...locale, code }]
      }
    })
  }, [])

  const deleteLocale = useCallback((code: string): void => {
    setSettings((current) => ({
      ...current,
      language: current.language === code ? 'zh-CN' : current.language,
      customLocales: current.customLocales.filter((item) => item.code !== code)
    }))
  }, [])

  const value = useMemo<PersonalizationApi>(() => ({
    settings,
    builtinTemplates: BUILTIN_TEMPLATES,
    activeBaseId: getBaseTemplate(settings).id,
    t,
    setLanguage,
    applyTemplate,
    updateStyle,
    createCustomTemplate,
    deleteCustomTemplate,
    resetStyle,
    saveLocale,
    deleteLocale
  }), [settings, t, setLanguage, applyTemplate, updateStyle, createCustomTemplate, deleteCustomTemplate, resetStyle, saveLocale, deleteLocale])

  return (
    <PersonalizationContext.Provider value={value}>
      {children}
      <style id="workbench-custom-css">{settings.customCss.slice(0, 12000)}</style>
    </PersonalizationContext.Provider>
  )
}

export function usePersonalization(): PersonalizationApi {
  const context = useContext(PersonalizationContext)
  if (!context) throw new Error('usePersonalization must be used inside PersonalizationProvider')
  return context
}
