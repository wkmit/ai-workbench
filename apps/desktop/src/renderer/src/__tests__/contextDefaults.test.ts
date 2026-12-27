import { describe, expect, it } from 'vitest'
import { resolveDefaultWorkspaceContext } from '../../../shared/contextDefaults'
import type { BusinessUnit, ProjectSummary, VersionSummary } from '../../../shared/types'

const project: ProjectSummary = {
  id: 'project-1',
  name: '默认上下文项目',
  short: '默认',
  summary: '',
  stage: '开发中',
  progress: 50,
  color: '#000',
  currentVersionId: 'version-2'
}

const units: BusinessUnit[] = [
  { id: 'unit-1', projectId: 'project-1', name: '第一业务单元', description: '', owner: '我', status: '进行中', versionCount: 1 },
  { id: 'unit-2', projectId: 'project-1', name: '当前版本所属业务单元', description: '', owner: '我', status: '进行中', versionCount: 1 }
]

const versions: VersionSummary[] = [
  { id: 'version-1', projectId: 'project-1', businessUnitId: 'unit-1', label: 'v0.1', date: '', summary: '', status: '开发中', releaseStatus: '开发中', isCurrent: false },
  { id: 'version-2', projectId: 'project-1', businessUnitId: 'unit-2', label: 'v0.2', date: '', summary: '', status: '开发中', releaseStatus: '开发中', isCurrent: true }
]

describe('resolveDefaultWorkspaceContext', () => {
  it('defaults to current project, current version and the business unit owning that version', () => {
    expect(resolveDefaultWorkspaceContext(project, versions, units, [
      { id: 'req-1', versionLabel: 'v0.1' },
      { id: 'req-2', versionLabel: 'v0.2' }
    ])).toEqual({
      projectId: 'project-1',
      businessUnitId: 'unit-2',
      versionId: 'version-2',
      versionLabel: 'v0.2',
      requirementId: 'req-2'
    })
  })

  it('falls back to the first business unit/version and keeps ids empty when there is no project data', () => {
    const withoutCurrent = versions.map((item) => ({ ...item, isCurrent: false }))
    expect(resolveDefaultWorkspaceContext({ ...project, currentVersionId: undefined }, withoutCurrent, units)).toMatchObject({
      projectId: 'project-1',
      businessUnitId: 'unit-1',
      versionId: 'version-1',
      versionLabel: 'v0.1',
      requirementId: ''
    })
    expect(resolveDefaultWorkspaceContext(null, [], [])).toEqual({
      projectId: '',
      businessUnitId: '',
      versionId: '',
      versionLabel: '',
      requirementId: ''
    })
  })
})
