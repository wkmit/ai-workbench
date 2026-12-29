import { BookOpenCheck, ChevronDown, Sparkles } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import MarkdownContent from './MarkdownContent'

const USAGE_GUIDE_MD = `# 工作台使用说明

> 这是 AI 工作台自身的操作手册。项目交付给业务用户的操作手册请使用「项目资产 → 操作手册」；后者是项目产出物，不是工作台系统说明。

## 一、工作台定位

AI 工作台是一个本地优先的产品交付工作台，用于管理项目、业务单元、版本、需求与交付文档，并通过总控 Agent 完成需求分析、BRP、原型、PRD、代码理解与项目记忆维护。

- 数据保存在本地工作空间的 .workbench 目录中，主要数据存储在 SQLite。
- AI 能力包括：总控、AI 记忆、知识库、技能、工作流、MCP 接入与密码箱。
- 交付产物包括：需求文档、设计文档、BRP、原型、PRD、操作手册、代码理解文档与各类项目文档。

## 二、总体使用流程

### 2.1 首次进入

1. 启动工作台，选择已有工作空间或新建工作空间。首次打开某个工作空间时，会自动显示「控制台新人指引」；也可以在本页点击「再次查看控制台新人指引」重播。
2. 确认顶栏的当前项目；没有项目时先在项目页创建。
3. 在设置页确认模型服务、上下文窗口和单轮工具调用上限。
4. 如需外部知识，在知识库中上传文档或从项目文档选择知识来源。

### 2.2 建立项目与版本

1. 在项目页新建项目，填写项目名称、概述和目标。
2. 维护业务单元；每个业务单元可关联多个代码库，代码库也可同时服务多个业务单元。
3. 新建版本并设置目标、发布状态和当前版本。
4. 在版本上拆分需求点，或调整需求所属版本。

### 2.3 需求、代码与文档准备

1. 在需求页录入需求与需求点，确认优先级和验收口径。
2. 填写设计逻辑、关键流程和影响范围。
3. 在代码库页逐个添加代码库（Git 地址或本地路径），填写模块 / 用途（如前端、后端、App 端或订单模块），选择项目与业务单元并为每条关联指定必填分支后保存配置。
4. 对未加载的代码库点击「加载记忆」，等待后台解析完成。
5. 在项目文档中维护背景资料、业务规则、接口说明和评审记录。

### 2.4 生成交付产物

1. 在 BRP 页面按版本生成业务需求描述。
2. 在原型页面生成并检查页面、流程、状态和异常。
3. 在 PRD 工坊按版本生成 PRD（标准、评审、轻量或 Ralph 用户故事模板）。
4. 手动编辑 PRD，确认截图穿插在对应章节中，再与需求点逐条对照。
5. 在「项目资产 → 操作手册」按版本生成面向业务用户的使用说明，作为项目产出物交付。

### 2.5 发布与持续维护

1. 将版本发布状态更新为开发中或已上线。
2. 需求或设计变更后，更新 BRP、原型、PRD 与操作手册。
3. 代码变化后，在代码库页点击「更新」，处理记忆差异后再应用。
4. 使用总控进行评审、影响分析、任务拆分和项目问答。
5. 查看看板待办与风险，未关闭事项继续在总控或需求页处理。

## 三、核心功能说明

### 3.1 工作空间、项目与版本

- 工作空间：所有项目数据和配置的本地边界。
- 项目：需求、版本、文档、代码库、记忆和会话的隔离单位。
- 业务单元：交付组织单位，可关联多个代码库；一个代码库也可同时服务多个业务单元。
- 版本：发布状态为未上线 / 开发中 / 已上线；每个版本独立维护 BRP、原型、PRD 和操作手册。

### 3.2 需求、需求点与设计

- 在需求页新建需求，选择业务单元、版本、优先级和负责人。
- 需求详情中维护完善、设计、交付状态。
- 需求点用于拆分可验证的功能与验收口径。
- 设计内容包括设计逻辑、关键流程、影响范围等，会进入原型、PRD 与操作手册。
- 需求拆解与设计分析会先读取项目记忆中的「已有功能与原逻辑」与「项目学习记忆」，可调用只读工具对照代码库中的页面、路由、接口、数据模型与既有流程；分析结果写清「复用 / 改造 / 新增」，避免忽略已有功能重复设计。

### 3.3 代码库与项目理解

- 支持在线 Git 仓库与本地目录。
- 同一项目、同一业务单元可关联多个代码库：逐个添加代码库，用「模块 / 用途」区分前端、后端、App 端或不同模块。
- 每个代码库是工作空间级共享实体，可关联多个项目与业务单元；每条「项目 + 业务单元」关联都必须选择一个分支，不同业务单元可选择相同或不同分支。
- 读取分支后在弹窗中筛选点选，或手动填写分支；同一代码库的缓存与索引按代码库共享、按分支提交复用。
- 列表可按「全部」或当前项目的某个业务单元筛选，并显示每个业务单元的关联分支。
- 保存配置后，在列表点击「加载记忆」后台解析；也可点击「加载全部未解析」。加载完成后生成代码理解文档（汇总全部启用的代码库），并写入项目记忆与版本记忆。
- 前端代码库索引会同时提取设计基线：框架 / UI 库、主色与辅助色、背景色与表面色、文字与次要文字色、边框色、侧边栏色、字体、圆角与布局特征，供原型生成和设计分析引用。
- 点击「编辑配置」可修改名称、模块 / 用途、来源、说明、启用状态与「项目 + 业务单元 + 分支」关联；停用的代码库不参与记忆与版本关联。
- 点击「更新」会重新解析当前代码库；若其记忆存在差异，会先弹出差异对比确认，再决定替换或取消。其他代码库不受影响。

### 3.4 BRP

- BRP 是版本级纯文字业务需求描述，不包含页面截图。
- 页面采用版本列表 + 详情结构。
- 详情支持更新 BRP、手动编辑、历史版本、版本对比。
- 更新或保存后自动同步到项目文档，并保留文档历史版本。
- 生成 BRP 时会先列出适用于当前业务单元的「现有功能与原逻辑（As-Is）」、相关已有功能与前端设计基线，再写版本范围（To-Be）。

### 3.5 原型

- 原型按版本聚合需求设计范围生成。
- 生成前会匹配代码库中相似的已有功能，并在原型顶部展示「已有功能对照」；
- 原型按前端代码库抽取的设计基线生成：主色、背景、表面色、文字、边框、字体、圆角、侧边栏与组件风格与现有项目一致；
- 原型按「生成 → 对照设计基线与已有功能自检 → 修正 → 复核」自动迭代；需求原型页签展示参考的前端代码库、自检得分、迭代轮数、每轮优化点和已有功能对照；
- 未索引到前端代码库时沿用默认风格并明确提示，加载代码库索引后重新生成即可切换到项目真实风格。
- 支持预览、编辑 HTML 草稿。
- 原型页面清单与线上截图用于 PRD 和界面相关文档。

### 3.6 PRD 工坊

- PRD 按版本独立维护，页面采用版本列表 + 详情结构。
- 详情页提供独立按钮与弹窗：更新 PRD、手动编辑、历史版本、版本对比。
- 更新 PRD 会基于最新需求、BRP、原型与代码库记忆重新生成章节，保留已有截图，并持续记录历史版本。
- PRD 的页面与交互章节会附带当前版本的已有功能与原逻辑对照及前端设计基线。
- 页面截图穿插在「页面与交互 / 原型 / 界面」相关章节内展示，不再集中放在文末。
- 可选模板：标准 PRD、评审版 PRD、轻量 PRD、Ralph 用户故事 PRD。

### 3.7 操作手册（项目产出物）

- 操作手册位于「项目资产 → 操作手册」，属于当前项目的交付产出物，按项目版本生成与维护。
- 它面向当前项目的业务用户（最终使用者），用于指导上手、日常操作、验收与异常处理；工作台自身的使用说明是当前这个页面，不是项目操作手册。
- 内容来源于版本需求、需求点、设计流程与 PRD，生成文案采用面向业务人员的操作口径。
- 支持按版本生成、更新、手动编辑、历史版本与版本对比；更新后会同步到项目文档。
- 需求或设计变化后应更新对应版本的项目操作手册。

### 3.8 总控

- 执行模式：常规写入直接执行；删除、切换项目/版本、修改核心信息等 P0 操作进入沙箱等待确认。
- 计划模式：只输出步骤与分析，不修改数据。
- 问答模式：基于当前项目知识与上下文回答，并尽量提供引用。
- 总控在切换页面时保持挂载，会话与流式状态不会丢失。

### 3.9 看板

看板聚合四个区域：重点待办、风险提示、当前需求、流程路径。每块区域支持「更多」抽屉查看完整内容；抽屉支持 Esc 关闭与焦点返回。

### 3.10 AI 记忆

- 设定记忆：人工维护 AI 角色、能力边界与工作规则。
- 项目记忆：项目概要、已有功能与原逻辑、项目学习记忆、功能流程、主线结构、核心链路、数据交互链路与代码记忆。
- 版本记忆：版本摘要、需求设计、需求点、关键流程、影响范围、BRP/PRD/风险摘要。
- 会话记忆：当前任务、最近用户输入、最近回复结论。
- 记忆内容按 Markdown 渲染；上下文按项目、版本、需求、会话分层注入。
- 记忆自我迭代：工作台根据已启用的代码库索引、需求与已确认设计自动提炼「项目学习记忆」，并**仅优化内置技能**中附加的「项目自学习补充」层（需求文档与设计、BRP、PRD、原型及总控内置技能）；自定义技能不会被自我迭代修改。只在已确认设计中提炼业务规则，草稿一律标注待确认；
- 代码库索引、需求或确认状态变化后自动触发迭代；证据未变化时不会重复写入记忆或内置技能版本。AI 记忆页「项目记忆」页签展示最新迭代的版本、证据统计、变更点与本次优化的内置技能及版本，可点击「立即自我迭代」强制生成下一版；
- 内置技能不可手动编辑、删除或回滚；每次自我迭代会更新其项目补充层并记录技能历史版本（只读）。内置技能的启用/停用仍可切换；人工设定与已确认基线始终优先。

### 3.11 知识库、技能与工作流

- 知识库：上传或从项目文档选择知识来源，支持「本地检索测试」弹窗。
- 技能：内置技能在列表中标记为「内置技能 · 自动迭代优化」，只读、不可手动编辑或删除，只能通过项目自我迭代更新；历史版本可查看但不可手动回滚。内置技能的启用/停用仍可切换。
- 自定义技能：支持新建、上传自定义 Skill（JSON 模板、带 front matter 的 Markdown 或纯文本 .txt）、启用/停用、编辑、导出模板、历史版本回滚与删除。上传的 Skill 默认启用并注入后续总控会话；上传文件见下方格式说明。
- 自定义 Skill 上传格式：JSON 与导出的技能模板一致（schemaVersion、entityType: "skill"、name、description、instructions）；Markdown 可在开头写 --- name: ... description: ... enabled: true ---，正文为指令；.txt 以文件名作为技能名。上传后生成项目自定义技能（不是内置技能）。
- 内置正式技能包括需求文档与设计、BRP 撰写与评审、原型设计与走查、PRD 撰写与评审（企业版），以及总控项目/需求/PRD 操作技能。
- 工作流：支持手动运行与定时触发，并记录运行结果。

### 3.12 MCP 接入与密码箱

- MCP 管理本地服务配置、连接状态、工具白名单与调用审计；审计支持服务端分页。
- 密码箱按环境管理凭据，支持自动填充与操作审计，审计支持分页、刷新和翻页。
- MCP、密码箱等页面在内部滚动，不产生页面级滚动条。

### 3.13 设置

- 配置模型服务：演示模式、DeepSeek、OpenAI 兼容、本地 Ollama 等；可同时添加多个独立模型配置并分别保存 API Key、地址、模型 ID 与价格，设为默认后也可在总控输入框切换。
- 上下文窗口默认 128000；单轮工具调用上限默认 32。
- 状态栏显示 tokens、缓存命中率、上下文占用、tok/s 与估算费用。
- 高级设置可分别配置未命中输入、缓存命中输入、缓存写入与输出单价；缓存单价留空时按输入单价估算。
- 缓存命中率只统计服务商实际返回缓存用量的样本；状态栏下方可展开请求级缓存日志，核对每次模型调用是否命中、是否刚压缩或切换模式。

### 3.14 界面个性化与前端模板

- 入口：设置 → 个性化。配置仅保存在本机，不会修改项目数据库或上传。
- 界面语言：内置简体中文与 English（Preview），即时切换并作用于工作台外壳、总览、命令面板、新人指引和个性化设置页。旧业务页面保留原文，可通过自定义语言包覆盖界面词条。
- 自定义语言包：在「界面语言 → 添加语言包」填写名称、语言代码与 JSON 词条，键使用界面中的中文原文，值为目标语言译文。保存后可在语言下拉框中选择。
- 内置前端模板：信号台（石墨网格 + 信号橙）、编辑台（暖纸 + 衬线标题 + 朱砂强调）、蓝图（深蓝图框 + 电光蓝 + 紧凑密度）。
- 样式微调：可调整强调色、信息密度、标题字体与自定义 CSS。强调色、阴影、选中态和焦点会随样式变量联动。
- 保存自己的模板：调好样式后填写模板名称与说明，点击「保存为新模板」，之后的微调会自动同步到该自定义模板；也可以删除自定义模板或恢复默认样式。

### 3.15 控制台新人指引

- 首次打开一个工作空间后自动出现，依次介绍工作台定位、总览与导航、交付链路、项目操作手册的归属，以及个性化设置。
- 支持上一步、下一步、跳过与 Esc 关闭；完成后按当前工作空间记住状态，不再重复打扰。
- 需要回顾时，进入「工具与系统 → 使用说明」，点击右上角的「再次查看控制台新人指引」。

## 四、推荐交付流程

1. 项目与版本：建立项目、业务单元和版本，确认当前版本。
2. 需求梳理：录入需求、需求点、设计逻辑与流程，明确范围与验收标准。
3. 代码理解：配置代码库和分支，加载或更新代码记忆。
4. 生成 BRP：确认当前版本业务目标、范围、规则与流程。
5. 生成原型：确认页面结构、关键路径、状态与异常。
6. 生成 PRD：选择模板，生成后手动评审与修改。
7. 生成项目操作手册：在「项目资产 → 操作手册」按版本生成面向业务用户的使用说明，必要时手动补充业务操作与常见问题。
8. 发布与复盘：确认版本状态，归档文档，更新项目与版本记忆。

## 五、界面与快捷操作

### 5.1 命令面板与全局搜索

- 顶栏「搜索或跳转」和 Ctrl/Cmd + K 会打开命令面板；输入页面名称可直接跳到对应工作区。
- 输入关键词后，在结果末尾选择「搜索全部内容」可按回车搜索项目、需求、文档、PRD、技能和工作流。
- Esc 关闭命令面板并返回触发按钮；从搜索结果可以直接打开对应页面或定位到具体条目。

### 5.2 项目切换与上下文

- 顶栏当前项目支持下拉切换项目。
- 切换项目会重新加载该项目的版本、需求、文档、技能、会话、记忆和代码库。
- 项目页可查看项目进度、当前版本和最近状态。

### 5.3 会话保持

- 总控组件在切换页面时保持挂载，正在流式输出的会话不会中断。
- 返回总控后可继续查看当前会话、工具调用和状态栏信息。
- 计划模式、执行模式、问答模式可在总控中切换。

### 5.4 抽屉、弹窗与焦点

- 看板四块区域的「更多」会打开右侧抽屉。
- 弹窗和抽屉支持 Esc 关闭，关闭后焦点返回触发按钮。
- 表单保存、危险操作确认和删除操作会显示独立确认或错误提示。

### 5.5 页面滚动

- 看板、控制、MCP 接入、密码箱与代码库页面主要在内部滚动。
- 操作手册、使用说明、项目与需求等长内容页面按文档方式滚动。
- 项目、需求、文档等列表会在内容超出时使用内部滚动区域和分页。

## 六、常见问题

### 6.1 PRD 更新后描述没有变化

确认在 PRD 详情中点击「更新 PRD」并在弹窗中确认。更新会基于当前版本最新需求、BRP、原型和代码库记忆重新生成章节，并保留线上截图和历史版本。

### 6.2 PRD 没有页面截图

先确认当前版本已经生成原型；然后进入 PRD 详情，在页面/原型相关章节标题旁点击「更新截图」。截图会穿插在该章节正文中展示。

### 6.3 代码库一直显示未加载

确认代码库配置已保存，在代码库列表点击该代码库的「加载记忆」或「加载全部未解析」，再查看后台加载任务状态和错误提示。在线仓库需要可访问的 Git 地址和网络；本地仓库需要有效的本地路径与所选分支。若按钮不可用，检查该代码库是否已停用。

### 6.4 代码记忆更新提示差异

更新代码库时会按当前代码库比较现有记忆与待更新记忆。有差异时先查看对比弹窗：取消会保留现有记忆，确认后使用新记忆替换。不同代码库独立保存与更新，不影响同一业务单元下的其他代码库。

### 6.5 原型没有复用现有项目风格

确认前端代码库已经完成索引且处于启用状态，并且其绑定分支已关联到当前需求所属业务单元。在原型页签查看「前端代码库风格自迭代」卡片：会列出参考的代码库、自检得分、迭代轮数与已有功能对照。未识别到前端设计基线时会提示沿用默认风格；补充代码库的 CSS 变量（主色、背景、字体、圆角等）并重新加载记忆后，重新生成版本原型即可。

### 6.6 项目学习记忆与内置技能何时更新

当已启用的代码库索引、需求或设计确认状态发生变化时，刷新项目记忆会自动触发自我迭代；证据未变化不会重复写入版本。也可以到「AI 记忆 → 项目记忆」点击「立即自我迭代」。自我迭代只会在内置技能的指令末尾附加或更新「项目自学习补充」层，内置技能不可手动编辑或删除；自定义 Skill 不会被自动改写，可上传后启用、编辑或停用。人工设定与已确认基线始终优先。

### 6.7 总控切页后会话状态异常

总控组件会保持挂载，正常情况下切页不会中断会话。若遇到异常，刷新工作台并检查后台错误，再确认当前会话仍关联正确项目和版本。

### 6.8 操作手册未显示所需内容

操作手册是项目产出物，位于「项目资产 → 操作手册」，按项目版本生成。确认当前页面选中的版本正确；如果该版本尚未生成，先点击「生成操作手册」，再按需手动编辑补充业务操作与常见问题。若你要找的是工作台自身的用法，请查看本页「使用说明」。
`

interface UsageHeading {
  id: string
  title: string
  level: 2 | 3
}

interface UsageSection {
  heading: UsageHeading
  index: number
  children: Array<{ heading: UsageHeading; index: number }>
}

interface Props {
  onOpenOnboarding?: () => void
}

export default function UsagePage({ onOpenOnboarding }: Props): React.JSX.Element {
  const documentRef = useRef<HTMLElement>(null)
  const headings = useMemo<UsageHeading[]>(() => {
    const result: UsageHeading[] = []
    for (const line of USAGE_GUIDE_MD.split('\n')) {
      const match = line.match(/^(#{2,3})\s+(.+)$/)
      if (match) result.push({ id: `usage-heading-${result.length}`, title: match[2].trim(), level: match[1].length as 2 | 3 })
    }
    return result
  }, [])
  const sections = useMemo<UsageSection[]>(() => {
    const groups: UsageSection[] = []
    for (const [index, heading] of headings.entries()) {
      if (heading.level === 2) {
        groups.push({ heading, index, children: [] })
      } else {
        groups[groups.length - 1]?.children.push({ heading, index })
      }
    }
    return groups
  }, [headings])
  const [activeId, setActiveId] = useState('')
  const [openSectionId, setOpenSectionId] = useState(() => sections.find((section) => section.children.length)?.heading.id || '')

  const jumpTo = (index: number): void => {
    const heading = headings[index]
    const scroller = documentRef.current
    if (!heading || !scroller) return
    setActiveId(heading.id)
    const targets = scroller.querySelectorAll<HTMLElement>('.markdown-body h2, .markdown-body h3')
    const target = targets[index]
    if (!target) return
    const top = scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16
    scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  }

  const selectSection = (section: UsageSection): void => {
    if (!section.children.length) {
      setOpenSectionId('')
      jumpTo(section.index)
      return
    }
    if (openSectionId === section.heading.id) {
      setOpenSectionId('')
      return
    }
    setOpenSectionId(section.heading.id)
    jumpTo(section.index)
  }

  return (
    <div className="usage-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">WORKBENCH · USER HANDBOOK</div>
          <h1>工作台使用说明</h1>
          <p className="subtle">AI 工作台自身的操作手册：主要功能、使用流程、个性化与新人指引。项目交付给业务用户的操作手册在「项目资产 → 操作手册」。</p>
        </div>
        <div className="head-actions">
          {onOpenOnboarding ? (
            <button className="btn" type="button" onClick={onOpenOnboarding}><Sparkles size={14} /> 再次查看控制台新人指引</button>
          ) : null}
          <span className="tag navy"><BookOpenCheck size={13} /> Markdown 文档</span>
          <span className="tag gray">{headings.length} 个章节</span>
        </div>
      </div>

      <div className="manual-layout usage-layout">
        <aside className="manual-toc panel">
          <div className="manual-toc-head">
            <div className="eyebrow">CONTENTS</div>
            <h3>文档目录</h3>
          </div>
          <nav className="manual-toc-list usage-toc-list" aria-label="使用说明目录">
            {sections.map((section) => {
              const hasChildren = section.children.length > 0
              const isOpen = hasChildren && openSectionId === section.heading.id
              const hasActiveChild = section.children.some((child) => child.heading.id === activeId)
              return (
                <div className={`usage-toc-group ${isOpen ? 'is-open' : ''}`} key={section.heading.id}>
                  <button
                    type="button"
                    className={`usage-toc-parent level-2 ${activeId === section.heading.id || hasActiveChild ? 'has-active' : ''} ${activeId === section.heading.id ? 'active' : ''}`.trim()}
                    aria-expanded={hasChildren ? isOpen : undefined}
                    aria-controls={hasChildren ? `${section.heading.id}-children` : undefined}
                    onClick={() => selectSection(section)}
                  >
                    <span>{section.heading.title}</span>
                    {hasChildren ? <ChevronDown size={13} className="usage-toc-chevron" aria-hidden="true" /> : null}
                  </button>
                  {isOpen ? (
                    <div className="usage-toc-children" id={`${section.heading.id}-children`}>
                      {section.children.map((child) => (
                        <button
                          key={child.heading.id}
                          type="button"
                          className={`level-3 ${activeId === child.heading.id ? 'active' : ''}`.trim()}
                          onClick={() => jumpTo(child.index)}
                        >
                          <span>{child.heading.title}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </nav>
        </aside>

        <article className="usage-document panel" ref={documentRef} tabIndex={0} aria-label="使用说明正文">
          <MarkdownContent content={USAGE_GUIDE_MD} />
        </article>
      </div>
    </div>
  )
}
