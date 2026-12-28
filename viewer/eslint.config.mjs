import book000Config from '@book000/eslint-config'
import nextCoreWebVitals from 'eslint-config-next/core-web-vitals'

// @book000/eslint-config と eslint-config-next はどちらも import と @typescript-eslint の plugin を登録する。
// pnpm の frozen install では同じバージョンでも別のpluginオブジェクトとして
// 解決される場合があり、ESLintが再定義として拒否するため、Next側の重複だけ除く。
const nextConfig = nextCoreWebVitals.map((entry) => {
  if (entry.plugins === undefined) return entry
  const plugins = Object.fromEntries(
    Object.entries(entry.plugins).filter(
      ([name]) => !['import', '@typescript-eslint'].includes(name),
    ),
  )
  return { ...entry, plugins }
})

const config = [
  ...book000Config,
  ...nextConfig,
  {
    // eslint-config-next 16 (eslint-plugin-react-hooks 7) は react-hooks のルールを追加で有効化する。
    // そのうち次の 2 つは既存コードが違反しており、サーバーコンポーネントの try/catch 構成などの
    // 書き換えが必要になるため、Next.js 16 への移行とは分離して無効化する。
    rules: {
      'react-hooks/error-boundaries': 'off',
      'react-hooks/set-state-in-effect': 'off',
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parserOptions: {
        project: ['tsconfig.json'],
      },
    },
  },
  {
    ignores: [
      '.next/**',
      'node_modules/**',
      'generated/**',
      'next-env.d.ts',
      'vitest.config.mts.timestamp-*.mjs',
    ],
  },
  {
    // postcss.config.js は CommonJS のままにする。
    // postcss の設定ローダーはこのファイルを同期的に解決し、ESM をサポートしないため。
    files: ['postcss.config.js'],
    rules: {
      'unicorn/prefer-module': 'off',
    },
  },
]

export default config
