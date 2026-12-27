import { FolderPlus, Plus } from 'lucide-react'

interface Props {
  onGoProjects: () => void
}

export default function NoProjectState({ onGoProjects }: Props): React.JSX.Element {
  return (
    <section className="no-project panel">
      <div className="no-project-icon"><FolderPlus size={30} /></div>
      <div className="eyebrow">EMPTY WORKSPACE</div>
      <h2>工作空间还没有项目</h2>
      <p>工作空间创建后不再自动生成演示项目。请先新建一个项目，再开始管理需求、文档、PRD、看板与总控会话。</p>
      <button className="btn primary" type="button" onClick={onGoProjects}>
        <Plus size={15} />
        去项目页新建项目
      </button>
    </section>
  )
}
