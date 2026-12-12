import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'
import commentAllowlist from './lint/comment-allowlist.json' with { type: 'json' }
import bannedMembers from './lint/banned-members.mjs'
import layerImports from './lint/layer-imports.mjs'
import noStackedDocBlocks from './lint/no-stacked-doc-blocks.mjs'
import noUnlistedComments from './lint/no-unlisted-comments.mjs'

const timerMessage = 'Timers live only in the idle scheduler, src/pi/idle-compact.ts. Do not time or defer your way out of an ordering race: fix the ordering itself (await the thing, or hand it over explicitly).'
const fsMessage = 'Files are read and written only under src/store/. Pass what you need in as a value or a function.'
const piMessage = 'Pi (@earendil-works/*) is imported only under src/pi/. Pass what you need in as a value or a function.'
const dynamicImportMessage = 'Imports are static: import() and typeof import("...") would slip past the layer rules. Write a static import from the layer that may have it.'
const moduleLoaderMessage = 'Imports are static: loading a module by name (createRequire, process.getBuiltinModule, process.mainModule) would slip past the layer rules. Write a static import from the layer that may have it.'
const nativeAddonMessage = 'Imports are static: process.dlopen loads a native addon by file name, past the layer rules. Depend on a package and import it statically.'
const importMetaMessage = 'import.meta reaches files and modules by name (import.meta.resolve, import.meta.url), past the layer rules. Pass the path or module in as a value from the layer that owns it.'
const ambientMessage = 'An ambient declaration (declare module "...", declare global) can retype what a layer imports. Fix the type where it is declared.'
const mappedTypeRenameMessage = "A mapped type with an as clause renames members, so a banned member could come back under another name, past the member bans. Write the keys out, or keep pi's names."
const compactionOwner = 'src/pi/idle-compact.ts'
const compactionMessage = `Only ${compactionOwner} triggers a compaction. Elsewhere, hand it the request (pass its function in as a value) instead of calling pi's compact member.`
const widenedCompactMessage = "Do not widen pi's compaction trigger: a value that carries pi's compact member must keep that member in the type it is assigned, passed or returned into, or a widened copy reaches the trigger by name. Keep the context's own type, or pass in only the values and functions the receiver needs."
const redeclaredCompactMessage = `Do not re-declare pi's compaction trigger: a member named compact outside ${compactionOwner} is a second way to compact. Take the owner's function as a parameter and name it for what it does.`

const bannedGlobals = [
  { names: ['globalThis', 'global'], message: 'globalThis and global reach any global by name, past the layer rules. Import what you need, or take it as a parameter.' },
  { names: ['Reflect'], message: 'Reflect reaches members by computed name, past the member bans. Use the member directly, or pass a function in.' },
  { names: ['eval'], message: 'eval runs code built from a string, past every rule. Write the code as code and pass the values that vary in as parameters.' },
  { names: ['Function'], message: 'Function and new Function build code from a string, past every rule. Write the code as code and pass the values that vary in as parameters.' },
  { names: ['require', 'module'], message: 'require and module load modules by name, past the layer rules. Use a static import.' },
  { names: ['AbortSignal'], message: 'Timers live only in the idle scheduler, src/pi/idle-compact.ts: AbortSignal.timeout is a timer, and any other use of the AbortSignal value would hide it. Take a signal as a parameter (the type is fine) or create an AbortController.' },
]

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
  selector: ':matches(Identifier[name=createRequire], MemberExpression[computed=true] > Literal[value=createRequire], MemberExpression[computed=true] > TemplateLiteral > TemplateElement[value.raw=createRequire])',
  message: moduleLoaderMessage,
}

const importMeta = { selector: 'MetaProperty[meta.name=import]', message: importMetaMessage }
const ambientDeclaration = { selector: ':matches(TSModuleDeclaration[kind=global], TSModuleDeclaration[id.type=Literal])', message: ambientMessage }
const mappedTypeRename = { selector: 'TSMappedType[nameType]', message: mappedTypeRenameMessage }

const deferralNames = ['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask']

// Flat config replaces a rule's options wholesale, so every directory builds its options here and the timer bans
// are part of every build: a directory cannot drop them by overriding.
const syntaxRules = ({ deferrals = deferralNames, fs = true, pi = true } = {}) => ['error',
  deferral(deferrals),
  nameArgument(timersModule, timerMessage),
  moduleLoaders,
  dynamicImport,
  importMeta,
  ambientDeclaration,
  mappedTypeRename,
  ...fs ? [nameArgument(fsModule, fsMessage)] : [],
  ...pi ? [nameArgument(piModule, piMessage)] : [],
]

const importRules = ({ paths = [] } = {}) => ['error', {
  paths: [...timersModules.map(name => ({ name, message: timerMessage })), ...paths],
}]

const bannedFs = fsModules.map(name => ({ name, message: fsMessage }))

const piPackage = '/node_modules/@earendil-works/pi-coding-agent/'
const nodeTypes = '/node_modules/@types/node/'
const processTypes = `${nodeTypes}process.d.ts`

// The fs-message bans are the process members that read or write a file by name (process.report writes one at a path its settings name): only src/store/ may reach them.
const memberBans = ({ fs = true } = {}) => ['error', {
  bans: [
    { name: 'compact', declaredUnder: piPackage, message: compactionMessage, redeclaredMessage: redeclaredCompactMessage, widenedMessage: widenedCompactMessage, except: [compactionOwner] },
    { name: 'nextTick', declaredUnder: nodeTypes, message: timerMessage },
    { name: 'getBuiltinModule', declaredUnder: nodeTypes, message: moduleLoaderMessage },
    { name: 'mainModule', declaredUnder: nodeTypes, message: moduleLoaderMessage },
    { name: 'dlopen', declaredUnder: nodeTypes, message: nativeAddonMessage },
    ...fs ? [
      { name: 'loadEnvFile', declaredUnder: nodeTypes, message: fsMessage },
      { name: 'report', declaredUnder: processTypes, message: fsMessage },
    ] : [],
  ],
}]

const globalBans = ['error', ...bannedGlobals.flatMap(({ names, message }) => names.map(name => ({ name, message })))]

const local = { rules: { 'banned-members': bannedMembers, 'layer-imports': layerImports, 'no-unlisted-comments': noUnlistedComments, 'no-stacked-doc-blocks': noStackedDocBlocks } }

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
      'local/layer-imports': 'error',
      'local/banned-members': memberBans(),
      'no-restricted-globals': globalBans,
      'local/no-unlisted-comments': ['error', { allowlist: commentAllowlist }],
      eqeqeq: 'error',
      'no-console': 'error',
      'no-restricted-syntax': syntaxRules(),
      'no-restricted-imports': importRules({ paths: bannedFs }),
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unused-vars': unusedVars,
      '@typescript-eslint/no-unnecessary-condition': ['error', { allowConstantLoopConditions: true }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowAny: false, allowBoolean: false, allowNullish: false, allowNumber: true, allowRegExp: false, allowNever: false }],
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
    },
  },
  {
    files: ['src/store/**/*.{ts,tsx,mts,cts}'],
    rules: {
      'local/banned-members': memberBans({ fs: false }),
      'no-restricted-syntax': syntaxRules({ fs: false }),
      'no-restricted-imports': importRules(),
    },
  },
  {
    files: ['src/pi/**/*.{ts,tsx,mts,cts}'],
    rules: { 'no-restricted-syntax': syntaxRules({ pi: false }) },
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
