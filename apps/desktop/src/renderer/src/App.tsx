import { useEffect, useState } from 'react'
import type {
  BootstrapData,
  GlobalSearchHit,
  ModelConfig,
  RecentWorkspace,
  RequirementFocusTarget,
  WorkspaceOpenResult
} from '../../shared/types'
import AppShell from './AppShell'
import OnboardingGuide from './OnboardingGuide'
import WorkspacePicker from './WorkspacePicker'

export type AppView =
  | 'home'
  | 'control'
  | 'delivery'
  | 'board'
  | 'search'
  | 'projects'
  | 'requirements'
  | 'docs'
  | 'code'
  | 'prd'
  | 'prototypes'
  | 'brp'
  | 'manual'
  | 'usage'
  | 'knowledge'
  | 'memory'
  | 'skills'
  | 'workflows'
  | 'mcp'
  | 'vault'
  | 'settings'
  | 'about'

export default function App(): React.JSX.Element {
  const [recent, setRecent] = useState<RecentWorkspace[]>([])
  const [bootstrap, setBootstrap] = useState<BootstrapData | null>(null)
  const [pendingInit, setPendingInit] = useState<{ path: string; reason: string } | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [view, setView] = useState<AppView>('home')
  const [searchQuery, setSearchQuery] = useState('')
  const [controlDraft, setControlDraft] = useState<{ key: number; text: string } | null>(null)
  const [requirementFocus, setRequirementFocus] = useState<RequirementFocusTarget | null>(null)
  const [docFocusId, setDocFocusId] = useState('')
  const [prdFocusVersionId, setPrdFocusVersionId] = useState('')
  const [onboardingOpen, setOnboardingOpen] = useState(false)

  const onboardingKey = (workspacePath: string): string => `ai-workbench.onboarding.v1:${workspacePath}`
  const isOnboardingDone = (workspacePath: string): boolean => {
    try {
      return window.localStorage.getItem(onboardingKey(workspacePath)) === 'done'
    } catch {
      return true
    }
  }

  const refreshRecent = async (): Promise<void> => {
    setRecent(await window.workbench.workspace.recent())
  }

  useEffect(() => {
    void refreshRecent()
  }, [])

  const refreshBootstrap = async (): Promise<BootstrapData> => {
    const data = await window.workbench.bootstrap.get()
    setBootstrap(data)
    return data
  }

  const loadBootstrap = async (): Promise<void> => {
    const data = await refreshBootstrap()
    setView('home')
    setControlDraft(null)
    setRequirementFocus(null)
    setDocFocusId('')
    setPrdFocusVersionId('')
    if (!isOnboardingDone(data.workspace.path)) setOnboardingOpen(true)
    await refreshRecent()
  }

  const handleResult = async (result: WorkspaceOpenResult): Promise<void> => {
    if (result.status === 'opened') {
      setPendingInit(null)
      setNotice('')
      await loadBootstrap()
      return
    }
    if (result.status === 'needsInit' && result.path) {
      setPendingInit({ path: result.path, reason: result.reason || '是否初始化工作空间？' })
      return
    }
    if (result.status === 'cancelled') return
    setNotice(result.reason || '工作空间操作失败')
  }

  const runWorkspaceAction = async (action: () => Promise<WorkspaceOpenResult>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setNotice('')
    try {
      await handleResult(await action())
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '工作空间操作失败')
    } finally {
      setBusy(false)
    }
  }

  const initializePending = async (): Promise<void> => {
    if (!pendingInit || busy) return
    setBusy(true)
    setNotice('')
    try {
      const result = await window.workbench.workspace.initializeAt(pendingInit.path)
      if (result.status === 'opened') {
        setPendingInit(null)
        await loadBootstrap()
      } else if (result.status !== 'cancelled') {
        setNotice(result.reason || '初始化工作空间失败')
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '初始化工作空间失败')
    } finally {
      setBusy(false)
    }
  }

  const switchWorkspace = async (): Promise<void> => {
    await window.workbench.workspace.close()
    setBootstrap(null)
    setPendingInit(null)
    setNotice('')
    setView('home')
    setControlDraft(null)
    setRequirementFocus(null)
    setDocFocusId('')
    setPrdFocusVersionId('')
    setOnboardingOpen(false)
    await refreshRecent()
  }

  const finishOnboarding = (): void => {
    if (bootstrap) {
      try {
        window.localStorage.setItem(onboardingKey(bootstrap.workspace.path), 'done')
      } catch {
        // The guide can be replayed from the handbook if local storage is unavailable.
      }
    }
    setOnboardingOpen(false)
  }

  const handleModelConfigChange = (modelConfig: ModelConfig): void => {
    setBootstrap((current) => current ? { ...current, modelConfig } : current)
  }

  const changeView = (next: AppView): void => {
    if (next !== 'requirements') setRequirementFocus(null)
    if (next !== 'docs') setDocFocusId('')
    if (next !== 'prd') setPrdFocusVersionId('')
    if (next !== 'control') setControlDraft(null)
    setView(next)
  }

  const usePromptWithControl = (text: string): void => {
    setRequirementFocus(null)
    setDocFocusId('')
    setPrdFocusVersionId('')
    setControlDraft({ key: Date.now(), text })
    setView('control')
  }

  const openRequirements = (target: Omit<RequirementFocusTarget, 'key'> = {}): void => {
    setRequirementFocus({ ...target, key: Date.now() })
    setView('requirements')
  }

  const openSearchHit = async (hit: GlobalSearchHit): Promise<void> => {
    setControlDraft(null)
    if (hit.projectId && hit.projectId !== bootstrap?.project?.id) {
      await window.workbench.projects.setCurrent(hit.projectId)
      await refreshBootstrap()
    }
    setRequirementFocus(null)
    setDocFocusId('')
    setPrdFocusVersionId('')
    if (hit.type === 'project') {
      setView('projects')
      return
    }
    if (hit.type === 'requirement') {
      setRequirementFocus({ requirementId: hit.id, key: Date.now() })
      setView('requirements')
      return
    }
    if (hit.type === 'document') {
      setDocFocusId(hit.id)
      setView('docs')
      return
    }
    if (hit.type === 'prd') {
      if (hit.versionId) setPrdFocusVersionId(hit.versionId)
      setView('prd')
      return
    }
    setView(hit.type === 'skill' ? 'skills' : 'workflows')
  }

  if (!bootstrap) {
    return (
      <WorkspacePicker
        recent={recent}
        busy={busy}
        notice={notice}
        pendingInit={pendingInit}
        onOpenExisting={() => runWorkspaceAction(() => window.workbench.workspace.chooseExisting())}
        onNewWorkspace={() => runWorkspaceAction(() => window.workbench.workspace.chooseNew())}
        onOpenRecent={(workspacePath) => runWorkspaceAction(() => window.workbench.workspace.openRecent(workspacePath))}
        onRefresh={() => { void refreshRecent() }}
        onInitialize={initializePending}
        onCancelInitialize={() => setPendingInit(null)}
      />
    )
  }

  return (
    <>
    <AppShell
      bootstrap={bootstrap}
      view={view}
      onViewChange={changeView}
      requirementFocus={requirementFocus}
      onOpenRequirements={openRequirements}
      docFocusId={docFocusId}
      prdFocusVersionId={prdFocusVersionId}
      onOpenSearchHit={openSearchHit}
      onSwitchWorkspace={switchWorkspace}
      onRefreshBootstrap={async () => { await refreshBootstrap() }}
      onModelConfigChange={handleModelConfigChange}
      controlDraft={controlDraft}
      onUsePromptWithControl={usePromptWithControl}
      onOpenOnboarding={() => setOnboardingOpen(true)}
      searchQuery={searchQuery}
      onGlobalSearch={(query) => {
        setControlDraft(null)
        setSearchQuery(query)
        setView('search')
      }}
    />
    {bootstrap && onboardingOpen ? (
      <OnboardingGuide
        open={onboardingOpen}
        workspaceName={bootstrap.workspace.name}
        hasProject={Boolean(bootstrap.project)}
        onClose={finishOnboarding}
        onPrimary={(view) => {
          finishOnboarding()
          changeView(view)
        }}
      />
    ) : null}
    </>
  )
}
