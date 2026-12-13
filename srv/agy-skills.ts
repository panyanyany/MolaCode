import path from 'node:path';
import { createLocalSkillAdapter, parseSkillFrontmatter } from './local-skill-scanner';
import type { SkillAdapter } from './skill-directory';

export { parseSkillFrontmatter };

const PROJECT_SKILL_DIRS = [
  ['.agents', 'skills'],
  ['.agent', 'skills'],
  ['_agents', 'skills'],
  ['_agent', 'skills'],
] as const;

export interface AgySkillAdapterOptions {
  homeDir?: string;
  builtinSkillsDir?: string;
}

/** 扫描反重力约定的项目、个人与内置技能目录，复用通用本地扫描底座。 */
export function createAgySkillAdapter(options: AgySkillAdapterOptions = {}): SkillAdapter {
  return createLocalSkillAdapter({
    homeDir: options.homeDir,
    projectDirs: PROJECT_SKILL_DIRS,
    resolveGlobalRoots: homeDir => [
      { dir: path.join(homeDir, '.gemini', 'config', 'skills'), source: '个人' },
      { dir: path.join(homeDir, '.agents', 'skills'), source: '个人' },
      { dir: options.builtinSkillsDir || path.join(homeDir, '.gemini', 'antigravity-cli', 'builtin', 'skills'), source: '内置' },
    ],
  });
}
