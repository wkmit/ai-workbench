import type { BusinessUnit, ProjectSummary, VersionSummary } from './types'

export interface DefaultWorkspaceContext {
  projectId: string
  businessUnitId: string
  versionId: string
  versionLabel: string
  requirementId: string
}

/**
 * One default-selection rule for every project/business-unit/version chooser:
 * current project -> business unit owning the current version (first unit as
 * fallback) -> current version -> an in-scope requirement when requested.
 */
export function resolveDefaultWorkspaceContext(
  project: ProjectSummary | null | undefined,
  versions: VersionSummary[],
  businessUnits: BusinessUnit[],
  requirements: Array<{ id: string; versionLabel: string }> = []
): DefaultWorkspaceContext {
  const projectId = project?.id || ''
  const version = versions.find((item) => item.id === project?.currentVersionId)
    || versions.find((item) => item.isCurrent)
    || versions[0]
  const businessUnitId = businessUnits.find((unit) => unit.id === version?.businessUnitId)?.id
    || businessUnits[0]?.id
    || ''
  const requirement = version
    ? requirements.find((item) => item.versionLabel === version.label)
    : undefined
  return {
    projectId,
    businessUnitId,
    versionId: version?.id || '',
    versionLabel: version?.label || '',
    requirementId: requirement?.id || ''
  }
}
