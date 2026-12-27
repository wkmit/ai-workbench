import type { PrdDocument, RequirementDetail, RequirementPoint } from '../shared/types'

export interface PrototypeScreenLike {
  id: string
  title: string
  type?: string
  requirementId?: string
  requirementTitle?: string
  requirementPointIds?: string[]
}

export interface ScreenRequirementNote {
  screenId: string
  title: string
  requirementId: string
  requirementTitle: string
  purpose: string
  points: string[]
  process: string[]
  rules: string[]
  permissions: string[]
  exceptions: string[]
  acceptance: string[]
  pending: string[]
  prdExcerpts: string[]
}

function clean(value: string): string {
  return value.replace(/\[来源:[^\]]+\]/g, '').replace(/[`*_#>]/g, '').replace(/\s+/g, ' ').trim()
}

function matchingLines(markdown: string, needles: string[], limit = 8): string[] {
  const useful = needles.map((item) => item.trim()).filter((item) => item.length >= 2)
  if (!useful.length) return []
  const result: string[] = []
  for (const raw of markdown.split(/\r?\n/)) {
    const line = clean(raw.replace(/^\s*[-*\d.]+\s*/, ''))
    if (!line || line.length < 4) continue
    if (useful.some((needle) => line.includes(needle))) {
      if (!result.includes(line) && result.length < limit) result.push(line)
    }
  }
  return result
}

export function buildVersionPrototypeAnnotations(
  screens: PrototypeScreenLike[],
  requirements: RequirementDetail[],
  prd: PrdDocument | null | undefined
): Record<string, ScreenRequirementNote> {
  const notes: Record<string, ScreenRequirementNote> = {}
  const prdMarkdown = prd ? prd.sections.map((section) => `## ${section.title}\n\n${section.body}`).join('\n\n') : ''
  for (const screen of screens) {
    if (screen.type === 'login') continue
    const requirement = requirements.find((item) => item.id === screen.requirementId)
      || requirements.find((item) => item.title === screen.requirementTitle)
      || (requirements.length === 1 ? requirements[0] : undefined)
    const points = requirement?.points || []
    const pointTitles = points.map((point) => point.title)
    const needles = [requirement?.title || screen.requirementTitle || '', ...pointTitles].filter(Boolean) as string[]
    const todoLines = (prdMarkdown ? prdMarkdown.split(/\r?\n/) : [])
      .map((line) => clean(line))
      .filter((line) => /TODO|待确认|待定/.test(line) && (!needles.length || needles.some((needle) => line.includes(needle))))
      .slice(0, 4)
    notes[screen.id] = {
      screenId: screen.id,
      title: screen.title,
      requirementId: requirement?.id || screen.requirementId || '',
      requirementTitle: requirement?.title || screen.requirementTitle || '版本通用页面',
      purpose: requirement?.summary || '该页面属于版本原型的通用交互初稿，用于支持业务讨论与流程验证。',
      points: points.map((point: RequirementPoint) => `${point.title}${point.detail ? `：${point.detail}` : ''}`),
      process: requirement?.designFlows.length ? requirement.designFlows : (requirement?.designFlow ? [requirement.designFlow] : []),
      rules: requirement?.designLogic ? [requirement.designLogic] : [],
      permissions: (requirement?.designImpacts || []).filter((impact) => /权限|角色|数据范围/.test(impact.dimension)).map((impact) => `${impact.detail}（${impact.status}）`),
      exceptions: (requirement?.designImpacts || []).filter((impact) => /异常|失败|恢复/.test(`${impact.dimension} ${impact.detail}`)).map((impact) => impact.detail),
      acceptance: points.length ? points.map((point) => `能够验证「${point.title}」的业务结果，并覆盖主要异常路径。`) : [],
      pending: todoLines,
      prdExcerpts: prdMarkdown ? matchingLines(prdMarkdown, needles, 8) : []
    }
  }
  return notes
}

function escapeJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Embed a clearly separated, read-only annotation layer into an existing prototype HTML. */
export function injectPrototypeAnnotations(html: string, notes: Record<string, ScreenRequirementNote>): string {
  const json = escapeJson(notes)
  const layer = `
<style id="prototype-annotation-style">
  body.pa-enabled #app{margin-right:var(--pa-width,360px)!important;width:auto!important}
  #prototype-annotation-panel{position:fixed;z-index:2147483000;top:0;right:0;bottom:0;width:var(--pa-width,360px);display:flex;flex-direction:column;background:#fbfdfe;border-left:1px solid #c9dce6;box-shadow:-10px 0 30px rgba(16,42,67,.12);font-family:"Segoe UI Variable Text","Microsoft YaHei UI","Microsoft YaHei",sans-serif;color:#26475e;font-size:12px;line-height:1.65;text-align:left;overflow:hidden}
  #prototype-annotation-panel *{box-sizing:border-box}
  #prototype-annotation-panel .pa-head{padding:14px 14px 11px;background:linear-gradient(135deg,#0f3d54,#0b7285);color:#fff;display:flex;align-items:flex-start;gap:8px}
  #prototype-annotation-panel .pa-head .pa-mark{display:grid;place-items:center;width:28px;height:28px;border-radius:8px;background:rgba(255,255,255,.16);font-weight:800;font-size:11px;flex:0 0 28px}
  #prototype-annotation-panel .pa-head h2{margin:0;font-size:14px;line-height:1.4;font-weight:750}
  #prototype-annotation-panel .pa-head small{display:block;margin-top:2px;color:#b8d7e3;font-size:10px}
  #prototype-annotation-panel .pa-head button{margin-left:auto;border:0;border-radius:6px;background:rgba(255,255,255,.14);color:#fff;padding:4px 7px;cursor:pointer;font-size:10px;flex:0 0 auto}
  #prototype-annotation-panel .pa-body{flex:1;min-height:0;overflow:auto;padding:11px 12px 18px}
  #prototype-annotation-panel .pa-page{padding:8px 9px;border:1px solid #d6e5ec;border-radius:8px;background:#f2f9fb;margin-bottom:9px}
  #prototype-annotation-panel .pa-page strong{display:block;color:#1b536b;font-size:12px}
  #prototype-annotation-panel .pa-page span{display:block;margin-top:2px;color:#658093;font-size:10.5px}
  #prototype-annotation-panel .pa-block{margin-top:9px;padding-top:8px;border-top:1px dashed #dbe7ed}
  #prototype-annotation-panel .pa-block h3{margin:0 0 4px;color:#0b6779;font-size:11px;font-weight:700}
  #prototype-annotation-panel .pa-block p,#prototype-annotation-panel .pa-block li{color:#395a70;font-size:11px;line-height:1.65}
  #prototype-annotation-panel .pa-block p{margin:0}
  #prototype-annotation-panel .pa-block ul{margin:0;padding-left:16px}
  #prototype-annotation-panel .pa-note{margin-top:9px;padding:7px 8px;border-radius:7px;background:#fff7ea;border:1px solid #efd7b8;color:#99672e;font-size:10.5px;line-height:1.6}
  #prototype-annotation-panel .pa-pending{margin-top:8px;padding:7px 8px;border-radius:7px;background:#fff3ef;color:#9d5039;font-size:10.5px}
  #prototype-annotation-panel .pa-foot{margin-top:10px;color:#91a3b1;font-size:10px;line-height:1.55}
  body.pa-collapsed #app{margin-right:46px!important}
  body.pa-collapsed #prototype-annotation-panel{width:46px}
  body.pa-collapsed #prototype-annotation-panel .pa-body,body.pa-collapsed #prototype-annotation-panel .pa-head>div,body.pa-collapsed #prototype-annotation-panel .pa-head>button{display:none}
  body.pa-collapsed #prototype-annotation-panel .pa-head{padding:10px 8px;justify-content:center}
  @media(max-width:1100px){:root{--pa-width:310px}}
</style>
<aside id="prototype-annotation-panel" data-prototype-annotations="requirement-notes" aria-label="需求注释（非产品界面）">
  <div class="pa-head"><span class="pa-mark">注</span><div><h2>需求注释</h2><small>非产品界面 · 当前页面的需求说明</small></div><button type="button" id="pa-collapse">收起</button></div>
  <div class="pa-body" id="pa-body"></div>
</aside>
<script id="prototype-annotation-data" type="application/json">${json}</script>
<script id="prototype-annotation-runtime">
(function(){
  try {
    var notes = JSON.parse(document.getElementById('prototype-annotation-data').textContent || '{}');
    var body = document.getElementById('pa-body');
    var button = document.getElementById('pa-collapse');
    var current = '';
    function esc(v){return String(v||'').replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
    function block(title, items){
      if(!items || !items.length) return '';
      return '<div class="pa-block"><h3>'+esc(title)+'</h3>'+(items.length===1?'<p>'+esc(items[0])+'</p>':'<ul>'+items.map(function(i){return '<li>'+esc(i)+'</li>'}).join('')+'</ul>')+'</div>';
    }
    function render(){
      var active = document.querySelector('.side-nav .nav-item.active[data-screen]');
      var id = active ? active.getAttribute('data-screen') : '';
      if (id === current && body.childNodes.length) return;
      current = id || '';
      var n = notes[current];
      if (!n) {
        body.innerHTML = '<div class="pa-block"><h3>当前页面</h3><p>该页面没有独立需求注释。请先完成登录或选择一个业务页面。</p></div><div class="pa-note">本原型为交互初稿，仅用于业务讨论与流程验证；视觉样式待产品、业务确认。</div>';
        return;
      }
      body.innerHTML = '<div class="pa-page"><strong>'+esc(n.title)+'</strong><span>所属需求：'+esc(n.requirementTitle||'版本通用页面')+'</span></div>'+
        block('页面目标 / 需求范围', n.purpose ? [n.purpose] : []) +
        block('需求点与验收口径', n.points) +
        block('关键流程', n.process) +
        block('业务规则', n.rules) +
        block('角色与权限', n.permissions) +
        block('异常与恢复', n.exceptions.length ? n.exceptions : ['按 PRD 与业务讨论结果补充失败提示、恢复路径与重试规则。']) +
        block('PRD 相关摘录', n.prdExcerpts) +
        (n.pending && n.pending.length ? '<div class="pa-pending"><strong>待确认</strong><ul>'+n.pending.map(function(i){return '<li>'+esc(i)+'</li>'}).join('')+'</ul></div>' : '') +
        '<div class="pa-note">原型初稿 · 交互待确认 · 非视觉定稿。演示数据与模拟交互不代表真实接口；正式口径以确认后的 BRP / PRD 为准。</div>' +
        '<div class="pa-foot">需求注释由当前 PRD / BRP / 需求设计生成，用于研发阅读当前页面。关闭注释配置或导出纯原型后不包含本面板。</div>';
    }
    document.body.classList.add('pa-enabled');
    button.addEventListener('click', function(){
      var collapsed = document.body.classList.toggle('pa-collapsed');
      button.textContent = collapsed ? '展开' : '收起';
    });
    var target = document.getElementById('app');
    if (target) new MutationObserver(render).observe(target,{childList:true,subtree:true});
    document.addEventListener('click', function(){setTimeout(render,20)});
    render();
  } catch (error) { /* Annotation rendering must never break the prototype. */ }
})();
</script>`
  return html.includes('id="prototype-annotation-panel"') ? html : html.replace('</body>', `${layer}\n</body>`)
}

/** Remove the annotation layer so screenshots and pure analysis always use the product-only prototype. */
export function stripPrototypeAnnotations(html: string): string {
  return html
    .replace(/<style id="prototype-annotation-style">[\s\S]*?<\/style>/g, '')
    .replace(/<aside id="prototype-annotation-panel"[\s\S]*?<\/aside>/g, '')
    .replace(/<script id="prototype-annotation-data"[\s\S]*?<\/script>/g, '')
    .replace(/<script id="prototype-annotation-runtime">[\s\S]*?<\/script>/g, '')
    .replace(/\n\s*<\/body>/, '\n</body>')
}

export function annotationHtmlSafe(value: string): string {
  return escapeHtml(value)
}

