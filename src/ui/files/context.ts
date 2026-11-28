import type { FileContext, FileProject } from '../../shared/files';

/** 会话属于项目根；旧会话按 cwd 精确匹配项目，不把子目录吞进父项目。 */
export function resolveFileContext(input: { cwd?: string | null; projectId?: string; projects: FileProject[] }): FileContext | undefined {
  const cwd = input.cwd?.replace(/[\\/]+$/, '') || (input.cwd === '/' ? '/' : '');
  const project = input.projects.find((item) => item.id === input.projectId)
    || input.projects.find((item) => cwd && cwd === item.path.replace(/[\\/]+$/, ''));
  if (project) return { projectId: project.id, root: project.path };
  return cwd ? { projectId: '', root: cwd } : undefined;
}

/** 悬停时只读取消息的快照，绝不回退到后来切换的全局项目。 */
export function readMessageFileContext(dataset: { fileProjectId?: string; fileRoot?: string }): FileContext | null {
  return dataset.fileRoot ? { projectId: dataset.fileProjectId || '', root: dataset.fileRoot } : null;
}
