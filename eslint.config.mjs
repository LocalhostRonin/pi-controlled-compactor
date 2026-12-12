import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'
import commentAllowlist from './lint/comment-allowlist.json' with { type: 'json' }
import noStackedDocBlocks from './lint/no-stacked-doc-blocks.mjs'
import noUnlistedComments from './lint/no-unlisted-comments.mjs'

const timerMessage = 'Timers live only in the idle scheduler, src/pi/idle-compact.ts. Do not time or defer your way out of an ordering race: fix the ordering itself (await the thing, or hand it over explicitly).'
const fsMessage = 'Files are read and written only under src/store/. Pass what you need in as a value or a function.'
const piMessage = 'Pi (@earendil-works/*) is imported only under src/pi/. Pass what you need in as a value or a function.'
const dynamicImportMessage = 'Imports are static: import() and typeof import("...") would slip past the layer rules.'
const coreMessage = 'src/core/ is pure and imports only its own files (./...): no Pi, no node modules, no ../store, no ../pi.'
const storeMessage = 'src/store/ imports src/core/ (../core/...), its own files, node:fs, node:fs/promises and node:path only.'
const rootMessage = 'src/index.ts only re-exports from ./pi/... and ./core/...; it holds no logic and imports nothing else.'
const piLayerMessage = 'src/pi/ imports src/core/ (../core/...), src/store/ (../store/...), its own files (./...) and Pi (@earendil-works/*) only; it must not import src/index.ts: the entry file imports src/pi/, never the reverse.'
const climbMessage = 'An import path may not step up in the middle (a/../b): name the target directly, so the layer rules see where it lands.'

const moduleNames = names => `/^(${names.join('|').replaceAll('/', '\\/')})$/`

const timersModules = ['node:timers', 'timers', 'node:timers/promises', 'timers/promises']
const timersModule = moduleNames(timersModules)
const fsModules = ['node:fs', 'fs', 'node:fs/promises', 'fs/promises']
const fsModule = moduleNames(fsModules)
const piModule = '/^@earendil-works\\//'

const deferral = names => {
  const name = `/^(${names.join('|')})$/`
  return {
    selector: `:matches(Identifier[name=${name}], MemberExpression[computed=true] > Literal[value=${name}], MemberExpression[computed=true] > TemplateLiteral > TemplateElement[value.raw=${name}])`,
    message: timerMessage,
  }
}

const nameArgument = (module, message) => ({
  selector: `CallExpression > Literal[value=${module}], CallExpression > TemplateLiteral > TemplateElement[value.raw=${module}]`,
  message,
})

const dynamicImport = { selector: 'ImportExpression, TSImportType', message: dynamicImportMessage }

const moduleLoaders = {
  selector: ':matches(Identifier[name=/^(createRequire|getBuiltinModule)$/], MemberExpression[computed=true] > Literal[value=/^(createRequire|getBuiltinModule)$/], MemberExpression[computed=true] > TemplateLiteral > TemplateElement[value.raw=/^(createRequire|getBuiltinModule)$/])',
  message: timerMessage,
}

const abortSignal = ':matches(Identifier[name=AbortSignal], MemberExpression[property.name=AbortSignal][computed=false], MemberExpression[property.value=AbortSignal][computed=true], MemberExpression[computed=true][property.quasis.0.value.raw=AbortSignal])'
const abortSignalTimeout = {
  selector: `MemberExpression:matches([computed=false][property.name=timeout], [computed=true][property.value=timeout], [computed=true][property.quasis.0.value.raw=timeout]) > ${abortSignal}.object`,
  message: timerMessage,
}

const deferralNames = ['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'nextTick']

// Flat config replaces a rule's options wholesale, so every directory builds its options here and the timer bans
// are part of every build: a directory cannot drop them by overriding.
const syntaxRules = ({ deferrals = deferralNames, fs = true, pi = true } = {}) => ['error',
  deferral(deferrals),
  nameArgument(timersModule, timerMessage),
  moduleLoaders,
  abortSignalTimeout,
  dynamicImport,
  ...fs ? [nameArgument(fsModule, fsMessage)] : [],
  ...pi ? [nameArgument(piModule, piMessage)] : [],
]

const importRules = ({ paths = [], patterns = [] } = {}) => ['error', {
  paths: [...timersModules.map(name => ({ name, message: timerMessage })), ...paths],
  patterns,
}]

const bannedFs = fsModules.map(name => ({ name, message: fsMessage }))
const bannedPi = { regex: '^@earendil-works/', message: piMessage, caseSensitive: true }
const climbing = { regex: '/\\.\\.(/|$)', message: climbMessage, caseSensitive: true }
const allowOnly = (allowed, message) => [{ regex: `^(?!${allowed.join('|')})`, message, caseSensitive: true }, climbing]

const local = { rules: { 'no-unlisted-comments': noUnlistedComments, 'no-stacked-doc-blocks': noStackedDocBlocks } }

const unusedVars = ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }]

export default defineConfig(
  { ignores: ['dist/**', 'coverage/**', 'e2e-artifacts/**', 'scratch/**', 'node_modules/**'] },
  {
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' },
  },
  {
    files: ['src/**/*.{ts,tsx,mts,cts}'],
    extends: [js.configs.recommended, tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { local },
    rules: {
      'local/no-unlisted-comments': ['error', { allowlist: commentAllowlist }],
      eqeqeq: 'error',
      'no-console': 'error',
      'no-restricted-syntax': syntaxRules(),
      'no-restricted-imports': importRules({ paths: bannedFs, patterns: [bannedPi] }),
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unused-vars': unusedVars,
      '@typescript-eslint/no-unnecessary-condition': ['error', { allowConstantLoopConditions: true }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowAny: false, allowBoolean: false, allowNullish: false, allowNumber: true, allowRegExp: false, allowNever: false }],
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
    },
  },
  {
    files: ['src/index.ts'],
    rules: { 'no-restricted-imports': importRules({ patterns: allowOnly(['\\./pi/', '\\./core/'], rootMessage) }) },
  },
  {
    files: ['src/core/**/*.{ts,tsx,mts,cts}'],
    rules: { 'no-restricted-imports': importRules({ patterns: allowOnly(['\\./'], coreMessage) }) },
  },
  {
    files: ['src/store/**/*.{ts,tsx,mts,cts}'],
    rules: {
      'no-restricted-syntax': syntaxRules({ fs: false }),
      'no-restricted-imports': importRules({ patterns: allowOnly(['\\./', '\\.\\./core/', 'node:fs$', 'node:fs/promises$', 'node:path$'], storeMessage) }),
    },
  },
  {
    files: ['src/pi/**/*.{ts,tsx,mts,cts}'],
    rules: {
      'no-restricted-syntax': syntaxRules({ pi: false }),
      'no-restricted-imports': importRules({ paths: bannedFs, patterns: allowOnly(['\\./', '\\.\\./core/', '\\.\\./store/', '@earendil-works/'], piLayerMessage) }),
    },
  },
  {
    files: ['src/pi/diagnostic.ts'],
    rules: { 'no-console': ['error', { allow: ['error'] }] },
  },
  {
    files: ['src/pi/idle-compact.ts'],
    rules: { 'no-restricted-syntax': syntaxRules({ deferrals: deferralNames.filter(name => name !== 'setTimeout'), pi: false }) },
  },
  {
    files: ['tests/**/*.ts', 'scripts/**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    plugins: { local },
    rules: {
      'local/no-stacked-doc-blocks': 'error',
      eqeqeq: 'error',
      '@typescript-eslint/no-unused-vars': unusedVars,
    },
  },
  {
    files: ['**/*.mjs'],
    extends: [js.configs.recommended],
    plugins: { local },
    rules: { 'local/no-stacked-doc-blocks': 'error', eqeqeq: 'error' },
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        AbortController: 'readonly',
      },
    },
  },
)
