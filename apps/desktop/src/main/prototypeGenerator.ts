import type { PrototypeDesignContext, PrototypeDesignMeta, RequirementDetail } from '../shared/types'
import { refinePrototypeDesign } from './prototypeRefinement'

export interface GeneratedPrototype {
  html: string
  screens: string[]
  generatedAt: string
  design?: PrototypeDesignMeta
}

type ScreenType =
  | 'login'
  | 'menu'
  | 'permission'
  | 'role'
  | 'profile'
  | 'scope'
  | 'approval'
  | 'export'
  | 'form'
  | 'list'
  | 'dashboard'
  | 'settings'
  | 'generic'

export interface ScreenModel {
  id: string
  title: string
  type: ScreenType
  hint: string
  domain: 'audit' | 'generic'
  requirementId?: string
  requirementTitle?: string
  /** Requirement points covered by this screen; used for traceability and annotations. */
  requirementPointIds?: string[]
}

const FIXED_TITLES: Partial<Record<ScreenType, string>> = {
  login: '登录',
  menu: '菜单管理',
  permission: '权限配置',
  role: '角色管理',
  profile: '个人中心',
  scope: '数据范围'
}

const PERMISSION_TREE = [
  {
    id: 'menu',
    title: '菜单管理',
    children: [
      { id: 'menu:view', title: '查看菜单' },
      { id: 'menu:add', title: '新增菜单' },
      { id: 'menu:edit', title: '编辑菜单' },
      { id: 'menu:delete', title: '删除菜单' }
    ]
  },
  {
    id: 'role',
    title: '角色管理',
    children: [
      { id: 'role:view', title: '查看角色' },
      { id: 'role:edit', title: '编辑角色' },
      { id: 'role:auth', title: '分配权限' }
    ]
  },
  {
    id: 'profile',
    title: '个人中心',
    children: [
      { id: 'profile:view', title: '查看资料' },
      { id: 'profile:edit', title: '修改资料' }
    ]
  }
]

const PERMISSION_ROWS = [
  { id: 'menu:view', name: '查看菜单', levelKey: 'menu', level: '菜单可见性', perm: 'system:menu:view', api: 'GET /api/menus' },
  { id: 'menu:add', name: '新增菜单', levelKey: 'button', level: '按钮操作', perm: 'system:menu:add', api: 'POST /api/menus' },
  { id: 'menu:edit', name: '编辑菜单', levelKey: 'button', level: '按钮操作', perm: 'system:menu:edit', api: 'PUT /api/menus/:id' },
  { id: 'menu:delete', name: '删除菜单', levelKey: 'button', level: '按钮操作', perm: 'system:menu:delete', api: 'DELETE /api/menus/:id' },
  { id: 'role:view', name: '查看角色', levelKey: 'menu', level: '菜单可见性', perm: 'system:role:view', api: 'GET /api/roles' },
  { id: 'role:edit', name: '编辑角色', levelKey: 'button', level: '按钮操作', perm: 'system:role:edit', api: 'PUT /api/roles/:id' },
  { id: 'role:auth', name: '分配权限', levelKey: 'button', level: '按钮操作', perm: 'system:role:auth', api: 'POST /api/roles/:id/permissions' },
  { id: 'profile:view', name: '查看资料', levelKey: 'menu', level: '菜单可见性', perm: 'system:profile:view', api: 'GET /api/profile' },
  { id: 'profile:edit', name: '修改资料', levelKey: 'button', level: '按钮操作', perm: 'system:profile:edit', api: 'PUT /api/profile' },
  { id: 'api:menus:list', name: '菜单列表接口', levelKey: 'api', level: '接口鉴权', perm: 'GET /api/menus', api: 'GET /api/menus' },
  { id: 'api:roles:save', name: '角色保存接口', levelKey: 'api', level: '接口鉴权', perm: 'POST /api/roles', api: 'POST /api/roles' },
  { id: 'api:profile:save', name: '资料保存接口', levelKey: 'api', level: '接口鉴权', perm: 'PUT /api/profile', api: 'PUT /api/profile' }
]

const DEFAULT_ROLE_PERMISSIONS: Record<string, string[]> = {
  SUPER_ADMIN: [
    'menu:view', 'menu:add', 'menu:edit', 'menu:delete',
    'role:view', 'role:edit', 'role:auth',
    'profile:view', 'profile:edit',
    'api:menus:list', 'api:roles:save', 'api:profile:save'
  ],
  OPS_ADMIN: ['menu:view', 'menu:add', 'menu:edit', 'role:view', 'profile:view', 'profile:edit', 'api:menus:list'],
  VIEWER: ['menu:view', 'role:view', 'profile:view']
}

function buildFlows(detail: RequirementDetail): string[] {
  const fromField = detail.designFlows.length
    ? detail.designFlows
    : detail.designFlow.split(/→|\r?\n/).map((item) => item.trim()).filter(Boolean)
  if (fromField.length) return fromField
  return detail.points.map((point) => point.title).filter(Boolean)
}

function splitFlowStep(step: string): { title: string; detail: string } {
  const match = step.trim().match(/^([^：:]{1,40})[：:]([\s\S]+)$/)
  if (match && match[2].trim()) return { title: match[1].trim(), detail: match[2].trim() }
  return { title: step.trim(), detail: '' }
}

function classifyScreen(title: string): ScreenType | 'skip' {
  const value = title.trim()
  if (!value) return 'skip'
  if (/测试|验收|回归|联调/.test(value)) return 'skip'
  if (/^(选择|筛选)/.test(value)) return 'skip'
  if (/登录|登陆|会话|认证|登出|超时/.test(value)) return 'login'
  if (/个人中心|个人资料|账号资料|资料修改|修改密码|改密/.test(value)) return 'profile'
  if (/角色/.test(value)) return 'role'
  if (/权限|鉴权|授权|访问控制/.test(value)) return 'permission'
  if (/菜单|导航/.test(value)) return 'menu'
  if (/数据范围|数据权限|范围预留/.test(value)) return 'scope'
  if (/审批|审核|评审/.test(value)) return 'approval'
  if (/导出|下载|报表|结果/.test(value)) return 'export'
  if (/看板|总览|首页|概览|统计/.test(value)) return 'dashboard'
  if (/设置|配置/.test(value)) return 'settings'
  if (/检索|查询|搜索|列表|清单/.test(value)) return 'list'
  if (/提交|申请|录入|表单|新增|编辑|填写/.test(value)) return 'form'
  return 'generic'
}

function cleanTitle(raw: string): string {
  return raw.replace(/[（(].*?[）)]/g, '').trim()
}

function buildScreens(
  detail: RequirementDetail,
  options: { allowFallback?: boolean; scope?: { requirementId?: string; requirementTitle?: string } } = {}
): ScreenModel[] {
  const context = [
    detail.title,
    detail.summary,
    detail.designLogic,
    detail.designNote,
    detail.designFlow
  ].join(' ')
  const domain: ScreenModel['domain'] = /审计|账期|报销|凭证|金额|财务/.test(context) ? 'audit' : 'generic'
  const screens: ScreenModel[] = []
  const usedTypes = new Set<ScreenType>()

  const add = (source: 'point' | 'flow', rawTitle: string, hint: string): void => {
    const type = classifyScreen(rawTitle)
    if (type === 'skip' || usedTypes.has(type)) return
    if (type === 'generic' && source === 'flow') return
    usedTypes.add(type)
    screens.push({
      id: `screen-${screens.length + 1}`,
      title: FIXED_TITLES[type] || cleanTitle(rawTitle) || '页面',
      type,
      hint,
      domain,
      requirementId: options.scope?.requirementId,
      requirementTitle: options.scope?.requirementTitle
    })
  }

  for (const point of detail.points) add('point', point.title, point.detail)
  for (const flow of buildFlows(detail)) {
    const parsed = splitFlowStep(flow)
    add('flow', parsed.title, parsed.detail)
  }

  if ((options.allowFallback ?? true) && !screens.some((screen) => screen.type !== 'login')) {
    screens.push({
      id: `screen-${screens.length + 1}`,
      title: '工作台',
      type: 'dashboard',
      hint: '',
      domain,
      requirementId: options.scope?.requirementId,
      requirementTitle: options.scope?.requirementTitle
    })
  }

  const loginScreens = screens.filter((screen) => screen.type === 'login')
  const appScreens = screens.filter((screen) => screen.type !== 'login')
  return [...loginScreens, ...appScreens]
}

function routeOf(screen: ScreenModel, index: number): string {
  const routes: Partial<Record<ScreenType, string>> = {
    menu: '/system/menu',
    permission: '/system/permission',
    role: '/system/role',
    profile: '/profile',
    scope: '/system/scope',
    approval: '/approval',
    export: '/export',
    form: '/form',
    list: '/list',
    dashboard: '/dashboard',
    settings: '/settings'
  }
  return routes[screen.type] || `/page/${index + 1}`
}

function componentOf(screen: ScreenModel): string {
  const components: Partial<Record<ScreenType, string>> = {
    menu: 'system/menu/index',
    permission: 'system/permission/index',
    role: 'system/role/index',
    profile: 'system/profile/index',
    scope: 'system/scope/index',
    approval: 'approval/index',
    export: 'export/index',
    form: 'form/index',
    list: 'list/index',
    dashboard: 'dashboard/index',
    settings: 'settings/index'
  }
  return components[screen.type] || 'page/index'
}

function permOf(screen: ScreenModel): string {
  const perms: Partial<Record<ScreenType, string>> = {
    menu: 'system:menu:view',
    permission: 'system:permission:view',
    role: 'system:role:view',
    profile: 'system:profile:view',
    scope: 'system:scope:view',
    approval: 'approval:view',
    export: 'export:view'
  }
  return perms[screen.type] || 'page:view'
}

function buildMenus(appScreens: ScreenModel[]): Array<Record<string, unknown>> {
  const menus: Array<Record<string, unknown>> = [
    {
      id: 'menu-root',
      parentId: null,
      name: '系统管理',
      path: '/system',
      component: 'Layout',
      perm: 'system',
      sort: 1,
      visible: true,
      enabled: true
    }
  ]
  appScreens.forEach((screen, index) => {
    menus.push({
      id: `menu-${screen.id}`,
      parentId: 'menu-root',
      name: screen.title,
      path: routeOf(screen, index),
      component: componentOf(screen),
      perm: permOf(screen),
      sort: index + 2,
      visible: true,
      enabled: true
    })
  })
  return menus
}

function buildRoles(): Array<Record<string, unknown>> {
  return [
    { id: 'role-super', name: '超级管理员', code: 'SUPER_ADMIN', users: ['admin'], status: '启用', builtin: true, color: '#0b7285' },
    { id: 'role-ops', name: '运营管理员', code: 'OPS_ADMIN', users: ['zhangmin', 'liulei', 'wangqi'], status: '启用', builtin: false, color: '#3b6ea5' },
    { id: 'role-viewer', name: '只读访客', code: 'VIEWER', users: ['guest01', 'guest02'], status: '启用', builtin: false, color: '#7a5aa6' }
  ]
}

function buildApprovals(detail: RequirementDetail, screens: ScreenModel[]): Array<Record<string, string>> {
  const text = [
    detail.title,
    detail.summary,
    detail.designLogic,
    ...screens.map((screen) => `${screen.title} ${screen.hint}`)
  ].join(' ')
  const subject = /导出|下载/.test(text)
    ? '导出申请'
    : /报销|费用/.test(text)
      ? '报销单'
      : /采购/.test(text)
        ? '采购申请'
        : '审批事项'
  return [
    { id: 'AP-2026-001', title: `${subject} #1024`, applicant: '张敏', date: '2026-12-17 10:24', amount: '12,800.00', status: '待审批' },
    { id: 'AP-2026-002', title: `${subject} #1025`, applicant: '李磊', date: '2026-12-17 09:40', amount: '6,420.00', status: '待审批' },
    { id: 'AP-2026-003', title: `${subject} #1023`, applicant: '王琪', date: '2026-12-16 16:05', amount: '28,000.00', status: '已通过' }
  ]
}

export function generateRequirementScreens(detail: RequirementDetail, allowFallback = false): ScreenModel[] {
  return buildScreens(detail, {
    allowFallback,
    scope: { requirementId: detail.id, requirementTitle: detail.title }
  }).map((screen) => ({ ...screen, requirementPointIds: detail.points.map((point) => point.id) }))
}

export function generateRequirementPrototype(detail: RequirementDetail, designContext?: PrototypeDesignContext): GeneratedPrototype {
  const screens = buildScreens(detail, {
    allowFallback: true,
    scope: { requirementId: detail.id, requirementTitle: detail.title }
  })
  return renderPrototypeFromScreens(screens, detail.title, detail, designContext)
}

export function renderPrototypeFromScreens(
  screens: ScreenModel[],
  title: string,
  detail: RequirementDetail,
  designContext?: PrototypeDesignContext
): GeneratedPrototype {
  const appScreens = screens.filter((screen) => screen.type !== 'login')
  const generatedAt = new Date().toISOString()
  const lastLogin = new Date().toLocaleString('zh-CN', { hour12: false })
  const data = {
    generatedAt,
    screens: screens.map((screen) => ({
      id: screen.id,
      title: screen.title,
      type: screen.type,
      domain: screen.domain,
      requirementId: screen.requirementId || '',
      requirementTitle: screen.requirementTitle || ''
    })),
    menus: buildMenus(appScreens),
    roles: buildRoles(),
    permissionTree: PERMISSION_TREE,
    permissionRows: PERMISSION_ROWS,
    rolePermissions: DEFAULT_ROLE_PERMISSIONS,
    approvals: buildApprovals(detail, screens),
    designContext: designContext ? {
      framework: designContext.framework || '',
      uiLibrary: designContext.uiLibrary || '',
      profile: designContext.profile || {},
      references: designContext.references || [],
      sourceRepositories: designContext.sourceRepositories || []
    } : null,
    profile: {
      account: 'admin',
      name: '管理员',
      nickname: '管理员',
      phone: '138****8000',
      email: 'admin@example.com',
      role: '超级管理员',
      lastLogin
    }
  }
  const dataJson = JSON.stringify(data).replace(/</g, '\\u003c')
  let html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="generator" content="INTERACTIVE PROTOTYPE" />
<meta name="prototype-version" content="interactive-prototype-v2" />
<meta name="design-framework" content="${escapeHtml(designContext?.framework || '')}" />
<meta name="design-ui-library" content="${escapeHtml(designContext?.uiLibrary || '')}" />
<title>${escapeHtml(title)} · 交互原型</title>
<style>
:root{font-family:"Segoe UI Variable Text","Microsoft YaHei UI","Microsoft YaHei",sans-serif;color:#203a50;background:#eef3f7;--brand:#0b7285;--brand-soft:#e8f5f4;--line:#e1eaf1;--muted:#8296a7;--navy:#102a43}
*{box-sizing:border-box}
html,body{height:100%;margin:0;overflow:hidden;background:#eef3f7}
#app{height:100%}
button,input,select,textarea{font:inherit}
button{cursor:pointer}
button:disabled{cursor:not-allowed;opacity:.45}
::-webkit-scrollbar{display:none}
*{scrollbar-width:none}
.ico{width:15px;height:15px;flex:0 0 15px}
.login-page{display:flex;height:100%;background:radial-gradient(circle at 18% 16%,#d9f1ee 0%,transparent 42%),linear-gradient(135deg,#f7fbfc 0%,#e8f0f7 100%)}
.login-art{display:flex;flex:1.05;flex-direction:column;justify-content:space-between;padding:48px 54px;background:linear-gradient(150deg,#0d2f47 0%,#12465c 58%,#0b7285 100%);color:#fff}
.brand{display:flex;align-items:center;gap:10px}
.brand-mark{display:grid;place-items:center;width:36px;height:36px;border-radius:10px;background:var(--brand);color:#fff;font-size:12px;font-weight:800;box-shadow:0 8px 18px rgba(11,114,133,.25)}
.login-art .brand-mark{background:rgba(255,255,255,.16)}
.brand strong{display:block;font-size:14px;line-height:1.3}
.brand small{display:block;color:#8ea4b5;font-size:10px}
.login-art .brand small{color:#a8c4d3}
.art-title{margin:auto 0;max-width:420px;font-size:36px;font-weight:800;line-height:1.35;letter-spacing:.5px}
.art-list{display:flex;flex-wrap:wrap;gap:8px;margin:18px 0 0;padding:0;list-style:none}
.art-list li{padding:6px 10px;border:1px solid rgba(255,255,255,.2);border-radius:8px;background:rgba(255,255,255,.08);font-size:11px;color:#d7e9f0}
.login-foot{color:#a8c4d3;font-size:10px}
.login-card{display:flex;flex:1;flex-direction:column;justify-content:center;width:100%;max-width:430px;padding:52px 56px}
.login-card h1{margin:26px 0 4px;color:var(--navy);font-size:24px}
.login-sub{margin:0 0 18px;color:#7e94a5;font-size:11px}
.field{display:flex;flex-direction:column;gap:5px;margin-top:12px}
.field>span{color:#617b8e;font-size:10px;font-weight:650}
.field input,.field select,.field textarea{width:100%;height:38px;padding:0 11px;border:1px solid #d6e2eb;border-radius:9px;background:#fff;color:#28465c;font-size:12px;outline:none}
.field textarea{height:92px;padding:9px 11px;resize:none;line-height:1.6}
.field input:focus,.field select:focus,.field textarea:focus{border-color:var(--brand);box-shadow:0 0 0 3px rgba(11,114,133,.1)}
.field input:disabled,.field select:disabled{background:#f3f7fa;color:#8ba0b0}
.login-row{display:flex;align-items:center;justify-content:space-between;margin:12px 0 4px;color:#7f94a5;font-size:10px}
.check{display:inline-flex;align-items:center;gap:6px;cursor:pointer}
.link{color:var(--brand);cursor:pointer}
.login-hint{margin-top:14px;color:#93a5b3;font-size:10px;text-align:center}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:34px;padding:0 13px;border:1px solid #d3e0e9;border-radius:8px;background:#fff;color:#2c4a61;font-size:11px;font-weight:650;white-space:nowrap}
.btn:hover{border-color:#b7cfdd;background:#f7fbfd}
.btn.primary{border-color:var(--brand);background:var(--brand);color:#fff}
.btn.primary:hover{background:#095e6e}
.btn.block{width:100%;height:40px;margin-top:14px}
.btn.small{height:30px;padding:0 10px;font-size:10px}
.form-error{margin-top:10px;padding:8px 10px;border:1px solid #f0c6b7;border-radius:8px;background:#fff5f0;color:#b4532a;font-size:10.5px}
.shell{display:flex;height:100%;background:#eef3f7}
.side{display:flex;flex-direction:column;width:214px;flex:0 0 214px;padding:18px 12px 14px;border-right:1px solid #dfe8ef;background:#fff}
.side .brand{padding:2px 7px 16px}
.side-title{margin:6px 8px 6px;color:#95a6b4;font-size:9px;font-weight:800;letter-spacing:1.2px}
.side-nav{display:flex;flex-direction:column;gap:3px;flex:1}
.nav-item{display:flex;align-items:center;gap:8px;width:100%;padding:9px 10px;border:0;border-radius:8px;background:transparent;color:#5f7a8e;font-size:11px;text-align:left}
.nav-item:hover{background:#f2f8fb;color:#36556c}
.nav-item.active{background:var(--brand-soft);color:var(--brand);font-weight:700}
.side-foot{padding:10px 8px 0;border-top:1px dashed var(--line);color:#9aabb8;font-size:9px}
.main{display:flex;flex:1;flex-direction:column;min-width:0}
.topbar{display:flex;align-items:center;justify-content:space-between;height:56px;flex:0 0 56px;padding:0 22px;border-bottom:1px solid #dfe8ef;background:#fff}
.crumbs{display:flex;align-items:center;gap:8px;color:#8296a7;font-size:10.5px}
.crumbs span{color:#b7c5d0}
.crumbs strong{color:#35556d;font-size:11px}
.top-actions{display:flex;align-items:center;gap:10px}
.role-chip{padding:4px 9px;border-radius:99px;background:#f0f5f9;color:#648094;font-size:9.5px}
.user-wrap{position:relative}
.user-btn{display:inline-flex;align-items:center;gap:5px;height:30px;padding:0 9px;border:1px solid #d8e4ed;border-radius:8px;background:#fff;color:#35556d;font-size:10.5px}
.user-menu{position:absolute;right:0;top:36px;z-index:20;width:128px;padding:5px;border:1px solid var(--line);border-radius:9px;background:#fff;box-shadow:0 12px 28px rgba(16,42,67,.14)}
.user-menu button{display:block;width:100%;padding:7px 9px;border:0;border-radius:6px;background:transparent;color:#4d6a80;font-size:10.5px;text-align:left}
.user-menu button:hover{background:#f2f8fb}
.content{flex:1;min-height:0;overflow:auto;padding:20px 24px 28px}
.page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;margin-bottom:14px}
.page-head h1{margin:0;color:var(--navy);font-size:21px;line-height:1.3}
.page-head p{margin:5px 0 0;color:#8196a7;font-size:10.5px;line-height:1.6}
.head-actions{display:flex;align-items:center;flex-wrap:wrap;justify-content:flex-end;gap:7px}
.panel{padding:16px 18px;border:1px solid var(--line);border-radius:13px;background:#fff;box-shadow:0 8px 24px rgba(16,42,67,.04)}
.toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px}
.search{display:flex;align-items:center;gap:6px;width:300px;height:33px;padding:0 10px;border:1px solid #d8e4ed;border-radius:8px;background:#fbfdff;color:#8ca0b0}
.search input{min-width:0;flex:1;border:0;background:transparent;color:#36556c;font-size:10.5px;outline:none}
.table-wrap{overflow:auto;border:1px solid var(--line);border-radius:10px}
.table{width:100%;border-collapse:collapse;font-size:10.5px}
.table th{padding:10px 11px;background:#f6fafc;color:#7e94a5;font-size:9.5px;font-weight:700;text-align:left;white-space:nowrap}
.table td{padding:10px 11px;border-top:1px solid #edf3f7;color:#5f788b;vertical-align:middle}
.table tbody tr:hover{background:#fafdff}
.table strong{color:#35556d;font-size:10.5px}
.table code{padding:2px 5px;border-radius:5px;background:#f1f6fa;color:#4f748e;font-family:Consolas,Monaco,monospace;font-size:9px}
.muted{color:#899dad;font-size:9.5px}
.tag{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:5px;background:#eef5fa;color:#5f7f96;font-size:8.5px;font-weight:700}
.tree-prefix{margin-right:5px;color:#a5b7c5}
.row-actions{display:flex;align-items:center;gap:8px;white-space:nowrap}
.link-btn{padding:0;border:0;background:transparent;color:var(--brand);font-size:10px;font-weight:650}
.link-btn:hover{text-decoration:underline}
.link-btn.danger{color:#c0552f}
.link-btn:disabled{color:#b9c6d1;text-decoration:none}
.switch{position:relative;display:inline-flex;width:32px;height:17px;flex:0 0 32px;border:0;border-radius:99px;background:#dce6ed;transition:.16s}
.switch::after{content:'';position:absolute;left:2px;top:2px;width:13px;height:13px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(16,42,67,.18);transition:.16s}
.switch.on{background:var(--brand)}
.switch.on::after{transform:translateX(15px)}
.table-foot{margin-top:9px;color:#97a9b7;font-size:9.5px;text-align:right}
.role-dot{display:inline-block;width:8px;height:8px;margin-right:6px;border-radius:50%}
.status{display:inline-flex;align-items:center;height:21px;padding:0 7px;border-radius:99px;font-size:9px;font-weight:700}
.status.on{background:#edf8f1;color:#2c7f56}
.status.off{background:#f2f4f6;color:#7f909d}
.status.pending{background:#fff4e8;color:#b9561f}
.tabs{display:flex;gap:2px;margin:-4px 0 14px;border-bottom:1px solid var(--line)}
.tab{height:36px;padding:0 12px;border:0;border-bottom:2px solid transparent;background:transparent;color:#7e93a4;font-size:10.5px}
.tab.active{border-bottom-color:var(--brand);color:var(--brand);font-weight:700}
.form-grid{display:grid;grid-template-columns:1fr 1fr;gap:2px 14px}
.form-grid .span-2{grid-column:1/-1}
.form-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
.form-stack{display:flex;flex-direction:column;gap:2px;max-width:420px}
.hint{margin:12px 0 0;color:#91a4b3;font-size:9.5px;line-height:1.7}
.profile-layout{display:grid;grid-template-columns:230px minmax(0,1fr);gap:14px;align-items:start}
.profile-card{display:flex;flex-direction:column;align-items:center;padding:22px 16px;text-align:center}
.avatar{display:grid;place-items:center;width:62px;height:62px;border-radius:50%;background:var(--brand-soft);color:var(--brand);font-size:22px;font-weight:800}
.profile-card h3{margin:11px 0 6px;color:#27475f;font-size:14px}
.profile-meta{display:flex;flex-direction:column;gap:2px;width:100%;margin-top:16px;padding-top:13px;border-top:1px dashed var(--line);color:#8699a9;font-size:9.5px;text-align:left}
.profile-meta strong{margin-bottom:7px;color:#466277;font-size:10.5px;overflow-wrap:anywhere}
.profile-panel{min-height:360px}
.scope-options{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.scope-option{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:13px 14px;border:1px solid var(--line);border-radius:10px;background:#fbfdff;text-align:left}
.scope-option:hover{border-color:#b9d7dc;background:#f7fcfc}
.scope-option.active{border-color:var(--brand);background:#f1faf9}
.scope-option strong{color:#35556d;font-size:11px}
.scope-option p{margin:0;color:#8296a7;font-size:9.5px;line-height:1.6}
.radio-dot{width:13px;height:13px;border:1px solid #bcccd8;border-radius:50%;background:#fff}
.scope-option.active .radio-dot{border:4px solid var(--brand)}
.permission-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.permission-tabs{display:inline-flex;gap:3px;padding:3px;border:1px solid #d8e4ed;border-radius:9px;background:#fbfdff}
.permission-tabs button{height:27px;padding:0 10px;border:0;border-radius:7px;background:transparent;color:#71899b;font-size:9.5px}
.permission-tabs button.active{background:var(--brand-soft);color:var(--brand);font-weight:700}
.permission-toolbar select{height:31px;padding:0 9px;border:1px solid #d8e4ed;border-radius:8px;background:#fff;color:#4f6e84;font-size:10px}
.level{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:5px;font-size:8.5px;font-weight:700}
.level-menu{background:#eef5fa;color:#5b7c93}
.level-button{background:#fff4e8;color:#b06a2e}
.level-api{background:#f2eefb;color:#7260a8}
.permission-note{margin-top:10px;color:#91a4b3;font-size:9.5px}
.forbidden{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:520px;padding:30px;border:1px solid var(--line);border-radius:14px;background:#fff;text-align:center}
.forbidden .code{color:#d5e1ea;font-size:86px;font-weight:800;line-height:1;letter-spacing:4px}
.forbidden h2{margin:12px 0 6px;color:#35556d;font-size:16px}
.forbidden p{margin:0 0 16px;color:#8296a7;font-size:10.5px}
.approval-layout{display:grid;grid-template-columns:300px minmax(0,1fr);gap:14px;align-items:start}
.approval-list{display:flex;flex-direction:column;gap:7px}
.approval-item{display:flex;flex-direction:column;gap:3px;padding:10px 11px;border:1px solid var(--line);border-radius:10px;background:#fbfdff;text-align:left}
.approval-item:hover{border-color:#c4dce3}
.approval-item.active{border-color:var(--brand);background:#f1faf9}
.approval-item strong{color:#35556d;font-size:10.5px}
.approval-item small{color:#8a9ead;font-size:9px}
.approval-item .status{align-self:flex-start;margin-top:2px}
.approval-id{color:#93a6b5;font-size:8.5px;font-weight:700;letter-spacing:.3px}
.approval-detail h3{margin:0 0 10px;color:#27475f;font-size:14px}
.detail-rows{display:grid;grid-template-columns:1fr 1fr;gap:10px 16px}
.detail-rows div{display:flex;flex-direction:column;gap:3px;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:#fbfdff}
.detail-rows span{color:#91a4b3;font-size:9px}
.detail-rows strong{color:#3e5c72;font-size:10.5px}
.approval-actions{display:flex;gap:8px;margin-top:14px}
.result-panel{display:flex;flex-direction:column;align-items:center;padding:34px 24px;text-align:center}
.result-icon{display:grid;place-items:center;width:58px;height:58px;border-radius:18px;background:#e9f7f1;color:#2c7f56;font-size:24px;font-weight:800}
.result-panel h2{margin:13px 0 5px;color:#27475f;font-size:17px}
.result-panel>p{margin:0;color:#8296a7;font-size:10.5px}
.file-row{display:flex;align-items:center;gap:11px;width:100%;max-width:520px;margin-top:18px;padding:12px 13px;border:1px solid var(--line);border-radius:11px;background:#fbfdff;text-align:left}
.file-ico{display:grid;place-items:center;width:38px;height:38px;flex:0 0 38px;border-radius:9px;background:#e8f5f4;color:var(--brand);font-size:9px;font-weight:800}
.file-row>div{min-width:0;flex:1}
.file-row strong{display:block;color:#35556d;font-size:10.5px}
.file-row small{display:block;margin-top:2px;color:#8fa2b1;font-size:9px}
.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-bottom:14px}
.stat{padding:16px 18px;border:1px solid var(--line);border-radius:12px;background:#fff}
.stat span{color:#8b9fb0;font-size:9.5px}
.stat strong{display:block;margin-top:6px;color:#214158;font-size:24px}
.shortcut-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.shortcut{display:flex;align-items:center;gap:9px;padding:12px 13px;border:1px solid var(--line);border-radius:10px;background:#fbfdff;color:#3d5b72;font-size:11px;text-align:left}
.shortcut:hover{border-color:#b9d7dc;background:#f5fcfb}
.empty-state{padding:40px 20px;color:#8fa3b3;font-size:11px;text-align:center}
.modal-backdrop{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(16,42,67,.42)}
.modal{width:min(680px,100%);max-height:92vh;overflow:auto;border-radius:14px;background:#fff;box-shadow:0 26px 70px rgba(8,31,48,.3)}
.modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:18px 20px 12px;border-bottom:1px solid var(--line)}
.modal-head h3{margin:3px 0 0;color:#27475f;font-size:15px}
.eyebrow{color:#86a1b3;font-size:8.5px;font-weight:800;letter-spacing:1px}
.modal-close{width:28px;height:28px;border:0;border-radius:8px;background:#f2f6f9;color:#6f889a;font-size:18px;line-height:1}
.modal-body{padding:8px 20px 16px}
.modal-foot{display:flex;justify-content:flex-end;gap:8px;padding:12px 20px 16px;border-top:1px solid var(--line)}
.perm-group{padding:10px 0;border-bottom:1px dashed var(--line)}
.perm-group:last-child{border-bottom:0}
.perm-parent{display:flex;align-items:center;gap:7px;color:#35556d;font-size:11px;cursor:pointer}
.perm-children{display:flex;flex-wrap:wrap;gap:8px 16px;margin:9px 0 0 22px}
.perm-child{display:inline-flex;align-items:center;gap:5px;color:#61798c;font-size:10px;cursor:pointer}
.toast{position:fixed;left:50%;bottom:28px;z-index:80;max-width:70%;padding:9px 15px;border-radius:9px;background:#12364d;color:#fff;font-size:11px;opacity:0;pointer-events:none;transform:translate(-50%,12px);transition:.18s}
.toast.show{opacity:1;transform:translate(-50%,0)}
.design-reference-strip{display:flex;align-items:flex-start;gap:12px;margin:0 0 14px;padding:10px 12px;border:1px solid #cfe0e8;border-radius:11px;background:#f4fafb}
.design-reference-head{flex:0 0 auto;max-width:230px}
.design-reference-head span{display:block;color:#35556d;font-size:10.5px;font-weight:800;letter-spacing:.2px}
.design-reference-head small{display:block;margin-top:3px;color:#8196a7;font-size:9px;line-height:1.55}
.design-reference-list{display:flex;flex:1;flex-wrap:wrap;gap:6px;min-width:0}
.design-reference{display:flex;flex-direction:column;gap:2px;max-width:240px;padding:6px 9px;border:1px solid #dbe7ed;border-radius:8px;background:#fff}
.design-reference strong{color:#3d5c72;font-size:9.5px;line-height:1.35}
.design-reference small{color:#7c93a5;font-size:8.8px;line-height:1.45;overflow-wrap:anywhere}
@media(max-width:760px){
  .login-page{flex-direction:column}
  .login-art{display:none}
  .login-card{max-width:none;padding:34px 24px}
  .shell{flex-direction:column}
  .side{width:100%;flex:0 0 auto;flex-direction:row;align-items:center;gap:8px;padding:10px 12px;border-right:0;border-bottom:1px solid #dfe8ef;overflow-x:auto}
  .side .brand{padding:0 6px 0 0}
  .side .brand small,.side-title,.side-foot{display:none}
  .side-nav{flex-direction:row;flex:0 0 auto;gap:4px}
  .nav-item{width:auto;white-space:nowrap;padding:7px 9px}
  .topbar{height:48px;flex-basis:48px;padding:0 12px}
  .content{padding:12px}
  .page-head{flex-direction:column}
  .profile-layout,.approval-layout{grid-template-columns:1fr}
  .form-grid,.stats,.shortcut-grid{grid-template-columns:1fr}
  .scope-options{grid-template-columns:1fr}
  .toolbar{align-items:stretch;flex-direction:column}
  .search{width:100%}
  .permission-toolbar{align-items:flex-start}
}
</style>
</head>
<body>
<div id="app"></div>
<div id="toast" class="toast"></div>
<script>
var DATA = ${dataJson};
var screens = DATA.screens || [];
var loginScreen = screens.filter(function (item) { return item.type === 'login'; })[0] || null;
var shellScreens = screens.filter(function (item) { return item.type !== 'login'; });
var firstShell = shellScreens.length ? shellScreens[0].id : '';
var state = {
  loggedIn: !loginScreen,
  screen: firstShell,
  userMenu: false,
  modal: null,
  loginError: '',
  loginUser: '',
  loginFailures: 0,
  loginLocked: false,
  menuSearch: '',
  menus: DATA.menus.slice(),
  roles: DATA.roles.slice(),
  rolePermissions: JSON.parse(JSON.stringify(DATA.rolePermissions)),
  profile: JSON.parse(JSON.stringify(DATA.profile)),
  profileTab: 'info',
  profileError: '',
  scope: 'self',
  permissionRole: DATA.roles.filter(function (item) { return !item.builtin; })[0] ? DATA.roles.filter(function (item) { return !item.builtin; })[0].code : DATA.roles[0].code,
  permissionFilter: 'all',
  show403: false,
  selectedApproval: 0,
  approvals: DATA.approvals.slice(),
  exportDone: false,
  formSubmitted: false,
  settings: { audit: true, notice: true, autoSave: false }
};
var toastTimer = null;

function getScreen(id) {
  for (var i = 0; i < screens.length; i += 1) if (screens[i].id === id) return screens[i];
  return null;
}
function shellScreenOfType(type) {
  for (var i = 0; i < shellScreens.length; i += 1) if (shellScreens[i].type === type) return shellScreens[i];
  return null;
}
function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char];
  });
}
function val(id) {
  var el = document.getElementById(id);
  return el ? el.value : '';
}
function toast(message) {
  var el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.className = 'toast show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.className = 'toast'; }, 1900);
}
function icon(type) {
  var paths = {
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    permission: '<path d="M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z"/><path d="M9 12l2 2 4-4"/>',
    role: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    profile: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    scope: '<path d="M4 6h16M4 12h16M4 18h16"/><circle cx="8" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="10" cy="18" r="2"/>',
    approval: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
    export: '<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M4 21h16"/>',
    form: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01"/>',
    dashboard: '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'
  };
  return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + (paths[type] || paths.list) + '</svg>';
}
function pageHead(title, sub, actions) {
  return '<div class="page-head"><div><h1>' + esc(title) + '</h1>' + (sub ? '<p>' + esc(sub) + '</p>' : '') + '</div>' + (actions ? '<div class="head-actions">' + actions + '</div>' : '') + '</div>';
}
function fieldHtml(label, inputHtml) {
  return '<label class="field"><span>' + esc(label) + '</span>' + inputHtml + '</label>';
}

function permHas(role, perm) {
  return (state.rolePermissions[role] || []).indexOf(perm) >= 0;
}
function permSet(role, perm, on) {
  var list = (state.rolePermissions[role] || []).slice();
  var index = list.indexOf(perm);
  if (on && index < 0) list.push(perm);
  if (!on && index >= 0) list.splice(index, 1);
  state.rolePermissions[role] = list;
}

function renderLogin() {
  return '<div class="login-page">' +
    '<section class="login-art">' +
      '<div class="brand"><div class="brand-mark">AI</div><div><strong>业务管理后台</strong><small>统一身份认证</small></div></div>' +
      '<div><div class="art-title">一个账号<br/>进入全部业务模块</div>' +
        '<ul class="art-list"><li>账号登录</li><li>角色权限</li><li>动态菜单</li><li>个人中心</li></ul></div>' +
      '<div class="login-foot">本地交互原型 · 仅用于需求评审演示</div>' +
    '</section>' +
    '<section class="login-card">' +
      '<div class="eyebrow">SIGN IN</div>' +
      '<h1>账号登录</h1>' +
      '<p class="login-sub">请输入账号和密码进入系统</p>' +
      fieldHtml('账号', '<input id="loginUser" value="' + esc(state.loginUser) + '" placeholder="请输入账号" autocomplete="off" />') +
      fieldHtml('密码', '<input id="loginPass" type="password" placeholder="请输入密码" />') +
      '<div class="login-row"><label class="check"><input type="checkbox" checked /> 记住登录状态</label><span class="link">忘记密码？</span></div>' +
      (state.loginError ? '<div class="form-error">' + esc(state.loginError) + '</div>' : '') +
      '<button type="button" class="btn primary block" data-act="start">登 录</button>' +
      '<div class="login-hint">演示账号 admin · 密码 123456</div>' +
    '</section>' +
  '</div>';
}

function renderDesignReferenceStrip() {
  var design = DATA.designContext || {};
  var refs = design.references || [];
  if (!refs.length) return '';
  var sources = (design.sourceRepositories || []).map(function (item) {
    return String(item.name || '') + (item.uiLibrary ? ' · ' + item.uiLibrary : '');
  }).filter(Boolean).join('、');
  var items = refs.map(function (ref) {
    var labels = ref.labels && ref.labels.length ? ref.labels.slice(0, 5) : (ref.components || []).slice(0, 3);
    return '<div class="design-reference"><strong>' + esc(ref.repositoryName || '') + (ref.module ? ' · ' + esc(ref.module) : '') + '</strong><small>' + esc(labels.join('、') || '参考现有页面结构') + '</small></div>';
  }).join('');
  return '<section class="design-reference-strip" data-design-references="true">' +
    '<div class="design-reference-head"><span>已有功能对照</span><small>参考前端代码库：' + esc(sources || '当前项目') + '</small></div>' +
    '<div class="design-reference-list">' + items + '</div>' +
  '</section>';
}
function renderShell(screen) {
  var current = screen;
  var crumbs = state.show403
    ? '403 无权限'
    : (current ? (current.requirementTitle ? current.requirementTitle + ' / ' + current.title : current.title) : '');
  var nav = shellScreens.map(function (item) {
    var active = !state.show403 && current && current.id === item.id;
    return '<button type="button" class="nav-item ' + (active ? 'active' : '') + '" data-act="go" data-screen="' + item.id + '" title="' + esc(item.requirementTitle ? item.requirementTitle + ' / ' + item.title : item.title) + '">' + icon(item.type) + '<span>' + esc(item.title) + '</span></button>';
  }).join('');
  var userMenu = '';
  if (state.userMenu) {
    userMenu = '<div class="user-menu">' +
      (shellScreenOfType('profile') ? '<button type="button" data-act="go-profile">个人中心</button><button type="button" data-act="go-password">修改密码</button>' : '') +
      (loginScreen ? '<button type="button" data-act="logout">退出登录</button>' : '') +
      '</div>';
  }
  return '<div class="shell">' +
    '<aside class="side">' +
      '<div class="brand"><div class="brand-mark">AI</div><div><strong>业务管理后台</strong><small>交互原型</small></div></div>' +
      '<div class="side-title">导航菜单</div>' +
      '<nav class="side-nav">' + nav + '</nav>' +
      '<div class="side-foot">v0.1 · 本地原型</div>' +
    '</aside>' +
    '<div class="main">' +
      '<header class="topbar">' +
        '<div class="crumbs">业务管理后台 <span>/</span> <strong>' + esc(crumbs) + '</strong></div>' +
        '<div class="top-actions">' +
          '<span class="role-chip">角色：' + esc(state.profile.role) + '</span>' +
          '<div class="user-wrap"><button type="button" class="user-btn" data-act="toggle-user">' + esc(state.profile.nickname || '管理员') + ' <span>▾</span></button>' + userMenu + '</div>' +
        '</div>' +
      '</header>' +
      '<main class="content">' + (state.show403 ? render403() : renderDesignReferenceStrip() + renderScreen(screen)) + '</main>' +
    '</div>' +
  '</div>' + (state.modal ? renderModal() : '');
}

function renderScreen(screen) {
  if (!screen) return '<div class="empty-state">暂无页面</div>';
  if (screen.type === 'menu') return renderMenuScreen(screen);
  if (screen.type === 'permission') return renderPermissionScreen(screen);
  if (screen.type === 'role') return renderRoleScreen(screen);
  if (screen.type === 'profile') return renderProfileScreen(screen);
  if (screen.type === 'scope') return renderScopeScreen(screen);
  if (screen.type === 'approval') return renderApprovalScreen(screen);
  if (screen.type === 'export') return renderExportScreen(screen);
  if (screen.type === 'form') return renderFormScreen(screen);
  if (screen.type === 'dashboard') return renderDashboardScreen(screen);
  if (screen.type === 'settings') return renderSettingsScreen(screen);
  return renderListScreen(screen);
}

function render403() {
  return '<div class="forbidden"><div class="code">403</div><h2>抱歉，您没有权限访问该页面</h2><p>当前账号缺少对应的菜单或接口权限，请联系管理员授权。</p><button type="button" class="btn primary" data-act="back-home">返回首页</button></div>';
}

function renderMenuScreen(screen) {
  var keyword = state.menuSearch.trim().toLowerCase();
  var list = state.menus.filter(function (menu) {
    if (!keyword) return true;
    return [menu.name, menu.path, menu.component, menu.perm].some(function (value) {
      return String(value || '').toLowerCase().indexOf(keyword) >= 0;
    });
  });
  var rows = list.map(function (menu) {
    var parent = menu.parentId ? state.menus.filter(function (item) { return item.id === menu.parentId; })[0] : null;
    return '<tr>' +
      '<td><strong>' + (parent ? '<span class="tree-prefix">└</span>' : '') + esc(menu.name) + '</strong></td>' +
      '<td><code>' + esc(menu.path) + '</code></td>' +
      '<td><span class="muted">' + esc(menu.component) + '</span></td>' +
      '<td><code>' + esc(menu.perm) + '</code></td>' +
      '<td>' + esc(menu.sort) + '</td>' +
      '<td><button type="button" class="switch ' + (menu.visible ? 'on' : '') + '" data-act="menu-visible" data-id="' + menu.id + '" aria-label="切换可见"></button></td>' +
      '<td><button type="button" class="switch ' + (menu.enabled ? 'on' : '') + '" data-act="menu-enabled" data-id="' + menu.id + '" aria-label="切换启用"></button></td>' +
      '<td><div class="row-actions">' +
        '<button type="button" class="link-btn" data-act="menu-edit" data-id="' + menu.id + '">编辑</button>' +
        '<button type="button" class="link-btn danger" data-act="menu-delete" data-id="' + menu.id + '"' + (menu.parentId ? '' : ' disabled') + '>删除</button>' +
      '</div></td>' +
    '</tr>';
  }).join('');
  var actions = '<button type="button" class="btn primary" data-act="menu-add">＋ 新增菜单</button>';
  return pageHead(screen.title, '维护后台菜单、路由路径与权限标识', actions) +
    '<div class="panel"><div class="toolbar">' +
      '<div class="search"><span>⌕</span><input id="menuSearch" value="' + esc(state.menuSearch) + '" placeholder="搜索菜单名称、路由或权限标识" /></div>' +
      '<button type="button" class="btn small" data-act="menu-expand">全部展开</button>' +
    '</div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>菜单名称</th><th>路由路径</th><th>组件路径</th><th>权限标识</th><th>排序</th><th>可见</th><th>状态</th><th>操作</th></tr></thead><tbody>' +
    (rows || '<tr><td colspan="8"><div class="empty-state">没有匹配的菜单</div></td></tr>') +
    '</tbody></table></div><div class="table-foot">共 ' + list.length + ' 条菜单</div></div>';
}

function renderRoleScreen(screen) {
  var rows = state.roles.map(function (role) {
    var disabled = role.builtin ? ' disabled' : '';
    return '<tr>' +
      '<td><span class="role-dot" style="background:' + role.color + '"></span><strong>' + esc(role.name) + '</strong>' + (role.builtin ? ' <span class="tag">内置</span>' : '') + '</td>' +
      '<td><code>' + esc(role.code) + '</code></td>' +
      '<td>' + role.users.length + ' 人</td>' +
      '<td><span class="status ' + (role.status === '启用' ? 'on' : 'off') + '">' + esc(role.status) + '</span></td>' +
      '<td><div class="row-actions">' +
        '<button type="button" class="link-btn" data-act="role-auth" data-id="' + role.id + '">授权</button>' +
        '<button type="button" class="link-btn" data-act="role-edit" data-id="' + role.id + '">编辑</button>' +
        '<button type="button" class="link-btn" data-act="role-toggle" data-id="' + role.id + '"' + disabled + '>' + (role.status === '启用' ? '停用' : '启用') + '</button>' +
        '<button type="button" class="link-btn danger" data-act="role-delete" data-id="' + role.id + '"' + disabled + '>删除</button>' +
      '</div></td>' +
    '</tr>';
  }).join('');
  return pageHead(screen.title, '维护角色，并为角色分配菜单与操作权限', '<button type="button" class="btn primary" data-act="role-add">＋ 新增角色</button>') +
    '<div class="panel"><div class="table-wrap"><table class="table"><thead><tr><th>角色名称</th><th>角色编码</th><th>绑定用户</th><th>状态</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    '<div class="table-foot">内置角色不可删除或停用；有用户关联的角色需先解除绑定。</div></div>';
}

function renderPermissionScreen(screen) {
  var role = state.roles.filter(function (item) { return item.code === state.permissionRole; })[0] || state.roles[0];
  var levels = [
    { id: 'all', label: '全部' },
    { id: 'menu', label: '菜单可见性' },
    { id: 'button', label: '按钮操作' },
    { id: 'api', label: '接口鉴权' }
  ];
  var rows = DATA.permissionRows.filter(function (row) {
    return state.permissionFilter === 'all' || row.levelKey === state.permissionFilter;
  }).map(function (row) {
    var on = permHas(role.code, row.id);
    return '<tr>' +
      '<td><strong>' + esc(row.name) + '</strong></td>' +
      '<td><span class="level level-' + row.levelKey + '">' + esc(row.level) + '</span></td>' +
      '<td><code>' + esc(row.perm) + '</code></td>' +
      '<td><code>' + esc(row.api) + '</code></td>' +
      '<td><button type="button" class="switch ' + (on ? 'on' : '') + '" data-act="perm-toggle" data-role="' + role.code + '" data-perm="' + row.id + '" aria-label="切换权限"></button></td>' +
    '</tr>';
  }).join('');
  var tabs = levels.map(function (level) {
    return '<button type="button" class="' + (state.permissionFilter === level.id ? 'active' : '') + '" data-act="perm-filter" data-level="' + level.id + '">' + level.label + '</button>';
  }).join('');
  var roleOptions = state.roles.map(function (item) {
    return '<option value="' + item.code + '"' + (item.code === role.code ? ' selected' : '') + '>' + esc(item.name) + '</option>';
  }).join('');
  return pageHead(screen.title, '按角色配置菜单、按钮与接口三级权限', '<button type="button" class="btn small" data-act="demo-403">模拟访问未授权页面</button>') +
    '<div class="panel"><div class="permission-toolbar">' +
      '<div class="permission-tabs">' + tabs + '</div>' +
      '<label class="check"><span class="muted">当前角色</span><select id="permRole">' + roleOptions + '</select></label>' +
    '</div>' +
    '<div class="table-wrap"><table class="table"><thead><tr><th>权限名称</th><th>层级</th><th>权限标识</th><th>接口</th><th>启用</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    '<div class="permission-note">接口鉴权为最终校验边界；未登录返回 401，已登录但无权限返回 403。</div></div>';
}

function renderProfileScreen(screen) {
  var profile = state.profile;
  var tabButtons = '<div class="tabs">' +
    '<button type="button" class="tab ' + (state.profileTab === 'info' ? 'active' : '') + '" data-act="profile-tab" data-tab="info">基本资料</button>' +
    '<button type="button" class="tab ' + (state.profileTab === 'password' ? 'active' : '') + '" data-act="profile-tab" data-tab="password">修改密码</button>' +
  '</div>';
  var body = '';
  if (state.profileTab === 'password') {
    body = '<div class="form-stack">' +
      fieldHtml('原密码', '<input id="profileOld" type="password" placeholder="请输入原密码" />') +
      fieldHtml('新密码', '<input id="profileNew" type="password" placeholder="至少 6 位字符" />') +
      fieldHtml('确认新密码', '<input id="profileConfirm" type="password" placeholder="请再次输入新密码" />') +
      (state.profileError ? '<div class="form-error">' + esc(state.profileError) + '</div>' : '') +
      '<div class="form-actions"><button type="button" class="btn primary" data-act="password-save">保存并重新登录</button></div>' +
    '</div><p class="hint">修改成功后当前会话将失效，需要使用新密码重新登录。</p>';
  } else {
    body = '<div class="form-grid">' +
      fieldHtml('账号', '<input id="profileAccount" value="' + esc(profile.account) + '" disabled />') +
      fieldHtml('角色', '<input value="' + esc(profile.role) + '" disabled />') +
      fieldHtml('姓名', '<input id="profileName" value="' + esc(profile.name) + '" />') +
      fieldHtml('昵称', '<input id="profileNickname" value="' + esc(profile.nickname) + '" />') +
      fieldHtml('手机号', '<input id="profilePhone" value="' + esc(profile.phone) + '" />') +
      fieldHtml('邮箱', '<input id="profileEmail" value="' + esc(profile.email) + '" />') +
    '</div><div class="form-actions"><button type="button" class="btn primary" data-act="profile-save">保存修改</button></div>';
  }
  return pageHead(screen.title, '管理个人资料与登录密码') +
    '<div class="profile-layout">' +
      '<aside class="panel profile-card">' +
        '<div class="avatar">' + esc((profile.nickname || profile.name || '管').slice(0, 1)) + '</div>' +
        '<h3>' + esc(profile.nickname || profile.name) + '</h3>' +
        '<span class="tag">' + esc(profile.role) + '</span>' +
        '<div class="profile-meta"><span>账号</span><strong>' + esc(profile.account) + '</strong><span>最近登录</span><strong>' + esc(profile.lastLogin) + '</strong></div>' +
      '</aside>' +
      '<section class="panel profile-panel">' + tabButtons + body + '</section>' +
    '</div>';
}

function renderScopeScreen(screen) {
  var options = [
    { id: 'self', name: '仅本人', desc: '只能查看本人创建或负责的数据' },
    { id: 'dept', name: '本部门', desc: '可查看本部门及下级部门数据' },
    { id: 'all', name: '全部', desc: '可查看全部数据' },
    { id: 'dealer', name: '经销商维度', desc: '按经销商组织范围查看数据（预留）' }
  ];
  var cards = options.map(function (option) {
    return '<button type="button" class="scope-option ' + (state.scope === option.id ? 'active' : '') + '" data-act="scope-set" data-scope="' + option.id + '">' +
      '<span class="radio-dot"></span><strong>' + option.name + '</strong><p>' + option.desc + '</p></button>';
  }).join('');
  return pageHead(screen.title, '配置角色的数据访问范围') +
    '<div class="panel"><div class="scope-options">' + cards + '</div>' +
    '<div class="form-actions"><button type="button" class="btn primary" data-act="scope-save">保存配置</button></div>' +
    '<p class="hint">本期为权限模型预留项，组织结构确认后生效。</p></div>';
}

function renderListScreen(screen) {
  var isAudit = screen.domain === 'audit';
  var columns = isAudit
    ? ['账期', '申请单号', '申请人', '金额（元）', '状态', '操作']
    : ['编号', '名称', '状态', '更新时间', '操作'];
  var rows = '';
  if (isAudit) {
    var auditRows = [
      ['2026-11', 'AU-202611-001', '张敏', '12,800.00', '已通过'],
      ['2026-11', 'AU-202611-002', '李磊', '6,420.00', '待审批'],
      ['2026-11', 'AU-202611-003', '王琪', '28,000.00', '待审批'],
      ['2026-10', 'AU-202610-018', '赵宁', '9,350.00', '已驳回'],
      ['2026-10', 'AU-202610-017', '陈晨', '4,780.00', '已通过']
    ];
    rows = auditRows.map(function (row) {
      var statusClass = row[4] === '已通过' ? 'on' : row[4] === '待审批' ? 'pending' : 'off';
      return '<tr><td>' + row[0] + '</td><td><code>' + row[1] + '</code></td><td>' + row[2] + '</td><td>' + row[3] + '</td><td><span class="status ' + statusClass + '">' + row[4] + '</span></td><td><div class="row-actions"><button type="button" class="link-btn" data-act="list-query">查看</button></div></td></tr>';
    }).join('');
  } else {
    var titles = ['示例数据', '待处理事项', '已归档记录', '待确认记录', '最近更新'];
    rows = titles.map(function (name, index) {
      return '<tr><td><code>REC-2026-' + String(index + 1).padStart(3, '0') + '</code></td><td><strong>' + name + '</strong></td><td><span class="status ' + (index % 2 === 0 ? 'on' : 'pending') + '">' + (index % 2 === 0 ? '正常' : '待处理') + '</span></td><td>2026-12-17</td><td><div class="row-actions"><button type="button" class="link-btn" data-act="list-query">查看</button></div></td></tr>';
    }).join('');
  }
  var head = columns.map(function (column) { return '<th>' + column + '</th>'; }).join('');
  var toolbar = '<div class="toolbar">' +
    (isAudit
      ? '<div class="search"><span>⌕</span><input placeholder="搜索申请单号或申请人" /></div>'
      : '<div class="search"><span>⌕</span><input placeholder="搜索名称或编号" /></div>') +
    '<div class="row-actions">' +
      '<button type="button" class="btn small" data-act="list-query">查询</button>' +
      '<button type="button" class="btn primary small" data-act="list-add">＋ 新增</button>' +
    '</div></div>';
  return pageHead(screen.title, isAudit ? '按账期筛选并查看申请记录' : '查询与管理当前模块数据') +
    '<div class="panel">' + toolbar +
    '<div class="table-wrap"><table class="table"><thead><tr>' + head + '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
    '<div class="table-foot">共 5 条记录</div></div>';
}

function renderApprovalScreen(screen) {
  var current = state.approvals[state.selectedApproval] || state.approvals[0];
  var list = state.approvals.map(function (item, index) {
    var statusClass = item.status === '待审批' ? 'pending' : item.status === '已通过' ? 'on' : 'off';
    return '<button type="button" class="approval-item ' + (index === state.selectedApproval ? 'active' : '') + '" data-act="approval-select" data-index="' + index + '">' +
      '<span class="approval-id">' + esc(item.id) + '</span><strong>' + esc(item.title) + '</strong><small>' + esc(item.applicant) + ' · ' + esc(item.date) + '</small>' +
      '<span class="status ' + statusClass + '">' + esc(item.status) + '</span></button>';
  }).join('');
  var detail = '';
  if (current) {
    var pending = current.status === '待审批';
    var currentClass = current.status === '待审批' ? 'pending' : current.status === '已通过' ? 'on' : 'off';
    detail = '<div class="approval-detail"><h3>' + esc(current.title) + '</h3>' +
      '<div class="detail-rows">' +
        '<div><span>申请人</span><strong>' + esc(current.applicant) + '</strong></div>' +
        '<div><span>提交时间</span><strong>' + esc(current.date) + '</strong></div>' +
        '<div><span>申请金额</span><strong>¥ ' + esc(current.amount) + '</strong></div>' +
        '<div><span>当前状态</span><strong><span class="status ' + currentClass + '">' + esc(current.status) + '</span></strong></div>' +
      '</div>' +
      (pending
        ? '<div class="approval-actions"><button type="button" class="btn primary" data-act="approval-approve">通过</button><button type="button" class="btn" data-act="approval-reject">驳回</button></div>'
        : '<p class="hint">该申请已处理，无需重复操作。</p>') +
      '</div>';
  }
  return pageHead(screen.title, '处理待审批事项并查看处理结果') +
    '<div class="approval-layout"><section class="panel"><div class="approval-list">' + list + '</div></section><section class="panel">' + detail + '</section></div>';
}

function renderExportScreen(screen) {
  return pageHead(screen.title, '查看处理结果并下载导出文件') +
    '<div class="panel result-panel">' +
      '<div class="result-icon">✓</div><h2>导出完成</h2><p>文件已生成，可以下载查看。</p>' +
      '<div class="file-row"><span class="file-ico">XLS</span><div><strong>数据导出_20261217.xlsx</strong><small>Excel 工作簿 · 128 KB · 刚刚生成</small></div>' +
      '<button type="button" class="btn primary" data-act="export-download">' + (state.exportDone ? '已下载' : '下载文件') + '</button></div>' +
    '</div>' +
    '<div class="panel" style="margin-top:14px"><div class="table-wrap"><table class="table"><thead><tr><th>文件名</th><th>生成时间</th><th>状态</th></tr></thead><tbody>' +
      '<tr><td><strong>数据导出_20261217.xlsx</strong></td><td>刚刚</td><td><span class="status on">可下载</span></td></tr>' +
      '<tr><td><strong>数据导出_20261216.xlsx</strong></td><td>昨天</td><td><span class="status on">已过期</span></td></tr>' +
    '</tbody></table></div></div>';
}

function renderFormScreen(screen) {
  if (state.formSubmitted) {
    return pageHead(screen.title) +
      '<div class="panel result-panel"><div class="result-icon">✓</div><h2>提交成功</h2><p>信息已保存，可在列表中查看。</p>' +
      '<div class="form-actions"><button type="button" class="btn" data-act="form-reset">继续填写</button></div></div>';
  }
  return pageHead(screen.title, '填写并提交信息') +
    '<div class="panel"><div class="form-grid">' +
      fieldHtml('名称', '<input id="formName" placeholder="请输入名称" />') +
      fieldHtml('类型', '<select id="formType"><option>普通</option><option>紧急</option></select>') +
      '<div class="span-2">' + fieldHtml('说明', '<textarea id="formNote" placeholder="请输入说明"></textarea>') + '</div>' +
    '</div><div class="form-actions"><button type="button" class="btn primary" data-act="form-submit">提交</button></div></div>';
}

function renderDashboardScreen(screen) {
  var shortcuts = shellScreens.filter(function (item) { return item.type !== 'dashboard'; }).slice(0, 6).map(function (item) {
    return '<button type="button" class="shortcut" data-act="go" data-screen="' + item.id + '">' + icon(item.type) + esc(item.title) + '</button>';
  }).join('');
  return pageHead(screen.title, '查看关键指标与快捷入口') +
    '<div class="stats"><div class="stat"><span>待办事项</span><strong>6</strong></div><div class="stat"><span>本周完成</span><strong>18</strong></div><div class="stat"><span>进行中</span><strong>3</strong></div></div>' +
    '<div class="panel"><div class="shortcut-grid">' + (shortcuts || '<div class="empty-state">暂无快捷入口</div>') + '</div></div>';
}

function renderSettingsScreen(screen) {
  var items = [
    { key: 'audit', label: '操作审计', desc: '记录关键操作日志' },
    { key: 'notice', label: '消息通知', desc: '接收待办与系统通知' },
    { key: 'autoSave', label: '自动保存', desc: '编辑时自动保存草稿' }
  ];
  var rows = items.map(function (item) {
    return '<tr><td><strong>' + item.label + '</strong><div class="muted">' + item.desc + '</div></td><td><button type="button" class="switch ' + (state.settings[item.key] ? 'on' : '') + '" data-act="setting-toggle" data-key="' + item.key + '" aria-label="切换设置"></button></td></tr>';
  }).join('');
  return pageHead(screen.title, '系统与模块配置') +
    '<div class="panel"><div class="table-wrap"><table class="table"><tbody>' + rows + '</tbody></table></div>' +
    '<div class="form-actions"><button type="button" class="btn primary" data-act="settings-save">保存设置</button></div></div>';
}

function renderModal() {
  if (!state.modal) return '';
  if (state.modal.type === 'menu') return renderMenuModal();
  if (state.modal.type === 'role') return renderRoleModal();
  if (state.modal.type === 'auth') return renderAuthModal();
  return '';
}

function renderMenuModal() {
  var editing = state.modal.id ? state.menus.filter(function (item) { return item.id === state.modal.id; })[0] : null;
  var parentOptions = '<option value="">根菜单</option>' + state.menus.filter(function (item) {
    return !item.parentId && (!editing || item.id !== editing.id);
  }).map(function (item) {
    return '<option value="' + item.id + '"' + (editing && editing.parentId === item.id ? ' selected' : '') + '>' + esc(item.name) + '</option>';
  }).join('');
  return '<div class="modal-backdrop"><div class="modal">' +
    '<div class="modal-head"><div><div class="eyebrow">MENU</div><h3>' + (editing ? '编辑菜单' : '新增菜单') + '</h3></div><button type="button" class="modal-close" data-act="modal-close">×</button></div>' +
    '<div class="modal-body"><div class="form-grid">' +
      fieldHtml('菜单名称', '<input id="menuName" value="' + esc(editing ? editing.name : '') + '" placeholder="例如：订单管理" />') +
      fieldHtml('上级菜单', '<select id="menuParent">' + parentOptions + '</select>') +
      fieldHtml('路由路径', '<input id="menuPath" value="' + esc(editing ? editing.path : '') + '" placeholder="/system/menu" />') +
      fieldHtml('组件路径', '<input id="menuComponent" value="' + esc(editing ? editing.component : '') + '" placeholder="system/menu/index" />') +
      fieldHtml('权限标识', '<input id="menuPerm" value="' + esc(editing ? editing.perm : '') + '" placeholder="system:menu:view" />') +
      fieldHtml('排序', '<input id="menuSort" type="number" value="' + (editing ? editing.sort : state.menus.length + 1) + '" />') +
      fieldHtml('是否可见', '<select id="menuVisible"><option value="1"' + (!editing || editing.visible ? ' selected' : '') + '>显示</option><option value="0"' + (editing && !editing.visible ? ' selected' : '') + '>隐藏</option></select>') +
      fieldHtml('是否启用', '<select id="menuEnabled"><option value="1"' + (!editing || editing.enabled ? ' selected' : '') + '>启用</option><option value="0"' + (editing && !editing.enabled ? ' selected' : '') + '>停用</option></select>') +
    '</div></div>' +
    '<div class="modal-foot"><button type="button" class="btn" data-act="modal-close">取消</button><button type="button" class="btn primary" data-act="menu-save" data-id="' + (editing ? editing.id : '') + '">保存</button></div>' +
  '</div></div>';
}

function renderRoleModal() {
  var editing = state.modal.id ? state.roles.filter(function (item) { return item.id === state.modal.id; })[0] : null;
  var disabled = editing && editing.builtin ? ' disabled' : '';
  return '<div class="modal-backdrop"><div class="modal">' +
    '<div class="modal-head"><div><div class="eyebrow">ROLE</div><h3>' + (editing ? '编辑角色' : '新增角色') + '</h3></div><button type="button" class="modal-close" data-act="modal-close">×</button></div>' +
    '<div class="modal-body"><div class="form-grid">' +
      fieldHtml('角色名称', '<input id="roleName" value="' + esc(editing ? editing.name : '') + '" placeholder="例如：区域运营" />') +
      fieldHtml('角色编码', '<input id="roleCode" value="' + esc(editing ? editing.code : '') + '" placeholder="REGION_OPS"' + disabled + ' />') +
      fieldHtml('状态', '<select id="roleStatus"><option' + (!editing || editing.status === '启用' ? ' selected' : '') + '>启用</option><option' + (editing && editing.status === '停用' ? ' selected' : '') + '>停用</option></select>') +
      '<div class="span-2">' + fieldHtml('绑定用户', '<input id="roleUsers" value="' + esc(editing ? editing.users.join(', ') : '') + '" placeholder="多个用户用逗号分隔，例如：zhangmin, liulei" />') + '</div>' +
    '</div></div>' +
    '<div class="modal-foot"><button type="button" class="btn" data-act="modal-close">取消</button><button type="button" class="btn primary" data-act="role-save" data-id="' + (editing ? editing.id : '') + '">保存</button></div>' +
  '</div></div>';
}

function renderAuthModal() {
  var role = state.roles.filter(function (item) { return item.id === state.modal.id; })[0];
  if (!role) return '';
  var groups = DATA.permissionTree.map(function (group) {
    var allOn = group.children.every(function (child) { return permHas(role.code, child.id); });
    var children = group.children.map(function (child) {
      return '<label class="perm-child"><input type="checkbox" data-act="auth-child" data-role="' + role.code + '" data-perm="' + child.id + '"' + (permHas(role.code, child.id) ? ' checked' : '') + ' /> ' + esc(child.title) + '</label>';
    }).join('');
    return '<div class="perm-group"><label class="perm-parent"><input type="checkbox" data-act="auth-parent" data-role="' + role.code + '" data-group="' + group.id + '"' + (allOn ? ' checked' : '') + ' /> <strong>' + esc(group.title) + '</strong></label><div class="perm-children">' + children + '</div></div>';
  }).join('');
  return '<div class="modal-backdrop"><div class="modal">' +
    '<div class="modal-head"><div><div class="eyebrow">PERMISSION</div><h3>' + esc(role.name) + ' · 权限授权</h3></div><button type="button" class="modal-close" data-act="modal-close">×</button></div>' +
    '<div class="modal-body">' + groups + '</div>' +
    '<div class="modal-foot"><button type="button" class="btn" data-act="modal-close">取消</button><button type="button" class="btn primary" data-act="auth-save">保存授权</button></div>' +
  '</div></div>';
}

function render() {
  var appEl = document.getElementById('app');
  if (loginScreen && !state.loggedIn) {
    appEl.innerHTML = renderLogin();
    return;
  }
  var screen = getScreen(state.screen) || shellScreens[0] || null;
  if (!screen) {
    appEl.innerHTML = '<div class="empty-state">暂无页面</div>';
    return;
  }
  appEl.innerHTML = renderShell(screen);
}

document.addEventListener('click', function (event) {
  var backdrop = event.target.closest('.modal-backdrop');
  if (backdrop && event.target === backdrop) {
    state.modal = null;
    render();
    return;
  }
  var el = event.target.closest('[data-act]');
  if (!el) return;
  var act = el.getAttribute('data-act');

  if (act === 'start') {
    var user = val('loginUser').trim();
    var pass = val('loginPass');
    state.loginUser = user;
    if (state.loginLocked) {
      state.loginError = '账号已锁定，请稍后重试';
      render();
      return;
    }
    if (!user || !pass) {
      state.loginError = '请输入账号和密码';
      render();
      return;
    }
    if (user === 'admin' && pass === '123456') {
      state.loggedIn = true;
      state.loginError = '';
      state.loginFailures = 0;
      state.screen = firstShell;
      state.modal = null;
      state.show403 = false;
      render();
      return;
    }
    state.loginFailures += 1;
    state.loginError = state.loginFailures >= 3 ? '连续失败次数过多，账号已锁定' : '账号或密码错误';
    if (state.loginFailures >= 3) state.loginLocked = true;
    render();
    return;
  }
  if (act === 'go') {
    state.screen = el.getAttribute('data-screen');
    state.show403 = false;
    state.userMenu = false;
    state.modal = null;
    render();
    return;
  }
  if (act === 'toggle-user') {
    state.userMenu = !state.userMenu;
    render();
    return;
  }
  if (act === 'go-profile' || act === 'go-password') {
    var profileScreen = shellScreenOfType('profile');
    if (profileScreen) {
      state.screen = profileScreen.id;
      state.profileTab = act === 'go-password' ? 'password' : 'info';
      state.profileError = '';
    } else {
      toast('当前原型没有个人中心页面');
    }
    state.userMenu = false;
    state.show403 = false;
    render();
    return;
  }
  if (act === 'logout') {
    state.userMenu = false;
    state.show403 = false;
    if (loginScreen) {
      state.loggedIn = false;
      state.loginError = '';
      state.screen = firstShell;
      render();
    } else {
      toast('原型演示：已退出登录');
    }
    return;
  }
  if (act === 'modal-close') {
    state.modal = null;
    render();
    return;
  }
  if (act === 'menu-add') {
    state.modal = { type: 'menu', id: '' };
    render();
    return;
  }
  if (act === 'menu-edit') {
    state.modal = { type: 'menu', id: el.getAttribute('data-id') };
    render();
    return;
  }
  if (act === 'menu-visible' || act === 'menu-enabled') {
    var menuId = el.getAttribute('data-id');
    for (var mi = 0; mi < state.menus.length; mi += 1) {
      if (state.menus[mi].id === menuId) {
        if (act === 'menu-visible') state.menus[mi].visible = !state.menus[mi].visible;
        else state.menus[mi].enabled = !state.menus[mi].enabled;
      }
    }
    render();
    return;
  }
  if (act === 'menu-delete') {
    var delId = el.getAttribute('data-id');
    var hasChildren = state.menus.some(function (item) { return item.parentId === delId; });
    if (hasChildren) {
      toast('请先删除子菜单');
    } else {
      state.menus = state.menus.filter(function (item) { return item.id !== delId; });
      render();
      toast('菜单已删除');
    }
    return;
  }
  if (act === 'menu-save') {
    var name = val('menuName').trim();
    var path = val('menuPath').trim();
    if (!name || !path) {
      toast('请填写菜单名称和路由路径');
      return;
    }
    var editingId = el.getAttribute('data-id');
    var record = {
      id: editingId || 'menu-custom-' + Date.now(),
      parentId: val('menuParent') || null,
      name: name,
      path: path,
      component: val('menuComponent').trim() || 'page/index',
      perm: val('menuPerm').trim() || 'page:view',
      sort: Number(val('menuSort')) || 1,
      visible: val('menuVisible') === '1',
      enabled: val('menuEnabled') === '1'
    };
    if (editingId) {
      state.menus = state.menus.map(function (item) { return item.id === editingId ? record : item; });
    } else {
      state.menus.push(record);
    }
    state.modal = null;
    render();
    toast(editingId ? '菜单已更新' : '菜单已新增');
    return;
  }
  if (act === 'role-add') {
    state.modal = { type: 'role', id: '' };
    render();
    return;
  }
  if (act === 'role-edit') {
    state.modal = { type: 'role', id: el.getAttribute('data-id') };
    render();
    return;
  }
  if (act === 'role-auth') {
    state.modal = { type: 'auth', id: el.getAttribute('data-id') };
    render();
    return;
  }
  if (act === 'role-save') {
    var roleName = val('roleName').trim();
    var roleCode = val('roleCode').trim();
    if (!roleName || !roleCode) {
      toast('请填写角色名称和角色编码');
      return;
    }
    var editRoleId = el.getAttribute('data-id');
    var users = val('roleUsers').split(/[,，、]/).map(function (item) { return item.trim(); }).filter(Boolean);
    if (editRoleId) {
      state.roles = state.roles.map(function (role) {
        if (role.id !== editRoleId) return role;
        return { id: role.id, name: roleName, code: roleCode, users: users, status: val('roleStatus'), builtin: role.builtin, color: role.color };
      });
    } else {
      state.roles.push({ id: 'role-custom-' + Date.now(), name: roleName, code: roleCode, users: users, status: val('roleStatus'), builtin: false, color: '#2c7f56' });
      state.rolePermissions[roleCode] = [];
    }
    state.modal = null;
    render();
    toast(editRoleId ? '角色已更新' : '角色已新增');
    return;
  }
  if (act === 'role-toggle') {
    var toggleId = el.getAttribute('data-id');
    state.roles = state.roles.map(function (role) {
      if (role.id !== toggleId || role.builtin) return role;
      return { id: role.id, name: role.name, code: role.code, users: role.users, status: role.status === '启用' ? '停用' : '启用', builtin: role.builtin, color: role.color };
    });
    render();
    toast('角色状态已更新');
    return;
  }
  if (act === 'role-delete') {
    var deleteId = el.getAttribute('data-id');
    var target = state.roles.filter(function (role) { return role.id === deleteId; })[0];
    if (target && target.builtin) {
      toast('内置角色不可删除');
      return;
    }
    if (target && target.users.length > 0) {
      toast('该角色已绑定用户，请先解除绑定');
      return;
    }
    state.roles = state.roles.filter(function (role) { return role.id !== deleteId; });
    render();
    toast('角色已删除');
    return;
  }
  if (act === 'auth-parent') {
    var parentRole = el.getAttribute('data-role');
    var groupId = el.getAttribute('data-group');
    var group = DATA.permissionTree.filter(function (item) { return item.id === groupId; })[0];
    if (group) {
      group.children.forEach(function (child) { permSet(parentRole, child.id, el.checked); });
    }
    render();
    return;
  }
  if (act === 'auth-child') {
    permSet(el.getAttribute('data-role'), el.getAttribute('data-perm'), el.checked);
    render();
    return;
  }
  if (act === 'auth-save') {
    state.modal = null;
    render();
    toast('权限已保存');
    return;
  }
  if (act === 'profile-tab') {
    state.profileTab = el.getAttribute('data-tab');
    state.profileError = '';
    render();
    return;
  }
  if (act === 'profile-save') {
    state.profile.name = val('profileName').trim() || state.profile.name;
    state.profile.nickname = val('profileNickname').trim() || state.profile.nickname;
    state.profile.phone = val('profilePhone').trim();
    state.profile.email = val('profileEmail').trim();
    render();
    toast('个人资料已保存');
    return;
  }
  if (act === 'password-save') {
    var oldPass = val('profileOld');
    var newPass = val('profileNew');
    var confirmPass = val('profileConfirm');
    if (!oldPass || !newPass || !confirmPass) {
      state.profileError = '请填写完整的密码信息';
      render();
      return;
    }
    if (newPass.length < 6) {
      state.profileError = '新密码至少 6 位';
      render();
      return;
    }
    if (newPass !== confirmPass) {
      state.profileError = '两次输入的新密码不一致';
      render();
      return;
    }
    state.profileError = '';
    state.profileTab = 'info';
    if (loginScreen) {
      state.loggedIn = false;
      state.loginError = '';
      state.loginUser = 'admin';
      render();
      toast('密码已修改，请重新登录');
    } else {
      render();
      toast('密码已修改');
    }
    return;
  }
  if (act === 'scope-set') {
    state.scope = el.getAttribute('data-scope');
    render();
    return;
  }
  if (act === 'scope-save') {
    toast('数据范围已保存');
    return;
  }
  if (act === 'perm-filter') {
    state.permissionFilter = el.getAttribute('data-level');
    render();
    return;
  }
  if (act === 'perm-toggle') {
    var permRole = el.getAttribute('data-role');
    var permId = el.getAttribute('data-perm');
    permSet(permRole, permId, !permHas(permRole, permId));
    render();
    return;
  }
  if (act === 'demo-403') {
    state.show403 = true;
    render();
    return;
  }
  if (act === 'back-home') {
    state.show403 = false;
    render();
    return;
  }
  if (act === 'approval-select') {
    state.selectedApproval = Number(el.getAttribute('data-index')) || 0;
    render();
    return;
  }
  if (act === 'approval-approve' || act === 'approval-reject') {
    var approval = state.approvals[state.selectedApproval];
    if (approval && approval.status === '待审批') {
      approval.status = act === 'approval-approve' ? '已通过' : '已驳回';
      render();
      toast(approval.status === '已通过' ? '审批已通过' : '审批已驳回');
    }
    return;
  }
  if (act === 'export-download') {
    state.exportDone = true;
    render();
    toast('已开始下载（原型演示）');
    return;
  }
  if (act === 'form-submit') {
    if (!val('formName').trim()) {
      toast('请填写名称');
      return;
    }
    state.formSubmitted = true;
    render();
    toast('提交成功');
    return;
  }
  if (act === 'form-reset') {
    state.formSubmitted = false;
    render();
    return;
  }
  if (act === 'setting-toggle') {
    var key = el.getAttribute('data-key');
    state.settings[key] = !state.settings[key];
    render();
    return;
  }
  if (act === 'settings-save') {
    toast('设置已保存');
    return;
  }
  if (act === 'list-query') {
    toast('已按条件查询（原型演示）');
    return;
  }
  if (act === 'list-add') {
    toast('原型演示：新增记录');
    return;
  }
  if (act === 'menu-expand') {
    state.menuSearch = '';
    render();
    toast('已显示全部菜单');
  }
});

document.addEventListener('change', function (event) {
  if (event.target && event.target.id === 'permRole') {
    state.permissionRole = event.target.value;
    render();
  }
});

document.addEventListener('input', function (event) {
  if (event.target && event.target.id === 'menuSearch') {
    state.menuSearch = event.target.value;
    render();
    var box = document.getElementById('menuSearch');
    if (box) {
      box.focus();
      try { box.setSelectionRange(box.value.length, box.value.length); } catch (error) {}
    }
  }
});

render();
</script>
</body>
</html>`
  if (designContext?.brandColor && /^#[0-9a-fA-F]{3,8}$/.test(designContext.brandColor)) {
    html = html.replace(/#0b7285/g, designContext.brandColor)
  }
  const refined = refinePrototypeDesign(html, designContext)
  return {
    html: refined.html,
    screens: screens.map((screen) => screen.title),
    generatedAt,
    design: refined.design
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
