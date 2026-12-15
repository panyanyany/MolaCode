import type { FileContext } from '../../shared/files';
import { filePathContains } from '../../shared/file-path-identity';

const STORAGE_KEY = 'webcoding.file-workspace.view.v1';
const MAX_PROJECTS = 32;
const MAX_EXPANDED_PATHS = 200;

export interface FileTreeViewState {
  expandedPaths: string[];
  selectedPath: string;
  showHidden: boolean;
  scrollTop: number;
}

interface PersistedProjectView extends FileTreeViewState {
  updatedAt: number;
}

interface PersistedEnvelope {
  version: 1;
  projects: Record<string, PersistedProjectView>;
}

export interface FileWorkspaceViewStorage {
  load(context: FileContext): FileTreeViewState | undefined;
  save(context: FileContext, state: FileTreeViewState): void;
}

export function fileWorkspaceStorageKey(context: FileContext): string {
  return JSON.stringify([context.projectId || '', context.root || '']);
}

export function createDefaultTreeViewState(root: string): FileTreeViewState {
  return {
    expandedPaths: root ? [root] : [],
    selectedPath: root,
    showHidden: false,
    scrollTop: 0,
  };
}

function sanitizeTreeViewState(raw: unknown, root: string): FileTreeViewState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const inProject = (candidate: string) => !root || filePathContains(root, candidate);
  const expanded = Array.isArray(record.expandedPaths)
    ? [...new Set(record.expandedPaths.filter((item): item is string => typeof item === 'string' && !!item.trim() && inProject(item)))].slice(0, MAX_EXPANDED_PATHS)
    : [];
  if (root && !expanded.includes(root)) expanded.unshift(root);
  const rawSelected = typeof record.selectedPath === 'string' && record.selectedPath.trim() ? record.selectedPath : '';
  const selectedPath = rawSelected && inProject(rawSelected) ? rawSelected : root;
  const showHidden = record.showHidden === true;
  const scrollTop = typeof record.scrollTop === 'number' && Number.isFinite(record.scrollTop) && record.scrollTop >= 0
    ? Math.round(record.scrollTop)
    : 0;
  return { expandedPaths: expanded, selectedPath, showHidden, scrollTop };
}

/** 仅持久化可序列化的文件树视图态（不存未保存草稿），带版本与 LRU 容量上限；存储不可用时静默降级。 */
export function createBrowserFileViewStorage(backing?: Pick<Storage, 'getItem' | 'setItem'> | null): FileWorkspaceViewStorage {
  const resolveStorage = (): Pick<Storage, 'getItem' | 'setItem'> | null => {
    if (backing !== undefined) return backing;
    try {
      return typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? globalThis.localStorage : null;
    } catch {
      return null;
    }
  };

  const readEnvelope = (): PersistedEnvelope => {
    const store = resolveStorage();
    if (!store) return { version: 1, projects: {} };
    try {
      const raw = store.getItem(STORAGE_KEY);
      if (!raw) return { version: 1, projects: {} };
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1) {
        return { version: 1, projects: {} };
      }
      const projects = (parsed as { projects?: unknown }).projects;
      if (!projects || typeof projects !== 'object' || Array.isArray(projects)) {
        return { version: 1, projects: {} };
      }
      return { version: 1, projects: { ...(projects as Record<string, PersistedProjectView>) } };
    } catch {
      return { version: 1, projects: {} };
    }
  };

  return {
    load(context) {
      const envelope = readEnvelope();
      const entry = envelope.projects[fileWorkspaceStorageKey(context)];
      return sanitizeTreeViewState(entry, context.root);
    },
    save(context, state) {
      const store = resolveStorage();
      if (!store || !context.root) return;
      const sanitized = sanitizeTreeViewState(state, context.root);
      if (!sanitized) return;
      const envelope = readEnvelope();
      const key = fileWorkspaceStorageKey(context);
      envelope.projects[key] = { ...sanitized, updatedAt: Date.now() };
      const keys = Object.keys(envelope.projects);
      if (keys.length > MAX_PROJECTS) {
        keys
          .sort((a, b) => Number(envelope.projects[b]?.updatedAt || 0) - Number(envelope.projects[a]?.updatedAt || 0))
          .slice(MAX_PROJECTS)
          .forEach((staleKey) => { delete envelope.projects[staleKey]; });
      }
      try {
        store.setItem(STORAGE_KEY, JSON.stringify(envelope));
      } catch {
        // 浏览器存储配额满或隐私模式受限时静默忽略，内存态仍可用。
      }
    },
  };
}
