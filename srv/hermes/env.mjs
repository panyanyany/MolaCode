import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const DEFAULT_ROOT = './hermes-agent';

function firstExisting(paths) {
  return paths.find((candidate) => candidate && existsSync(candidate)) || null;
}

export function resolveHermesEnv(input = {}, processEnv = process.env) {
  const root = String(input.hermesRoot || processEnv.HERMES_AGENT_ROOT || DEFAULT_ROOT);
  const configuredPython = String(input.hermesPython || processEnv.HERMES_PYTHON || '').trim();
  const python = configuredPython || firstExisting([
    join(root, '.venv/bin/python'),
    join(root, 'venv/bin/python'),
    join(root, '.venv/bin/python3'),
    join(root, 'venv/bin/python3'),
  ]) || 'python3';
  const pyPath = String(processEnv.PYTHONPATH || '').trim();

  return {
    root,
    python,
    env: {
      ...processEnv,
      // 中文注释：Hermes 源码未安装成 site-package 时，必须把仓库根加入 PYTHONPATH，避免导入 tui_gateway 失败。
      PYTHONPATH: pyPath ? `${root}${delimiter}${pyPath}` : root,
      HERMES_PYTHON_SRC_ROOT: root,
      HERMES_CWD: String(input.cwd || processEnv.HERMES_CWD || root),
    },
  };
}

