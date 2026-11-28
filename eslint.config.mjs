// @ts-check
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // 排除迁移中的大文件（app.ts 是 app.js 的 de-IIFE 快照，@ts-nocheck）
  { ignores: ['src/app.ts', 'node_modules/**', 'dist/**'] },

  ...tseslint.configs.recommended,

  {
    rules: {
      // 迁移初期关闭容易触发但价值低的规则
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-non-null-assertion': 'warn',
    },
  },
);
