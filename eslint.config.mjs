import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'
import commentAllowlist from './lint/comment-allowlist.json' with { type: 'json' }
import bannedMembers from './lint/banned-members.mjs'
import layerImports from './lint/layer-imports.mjs'
import noStackedDocBlocks from './lint/no-stacked-doc-blocks.mjs'
import noUnlistedComments from './lint/no-unlisted-comments.mjs'
import piImports from './lint/pi-imports.mjs'
import windowBrand from './lint/window-brand.mjs'
import { PI_ALLOWED_IMPORTS, PI_PACKAGE_DECLARED_UNDER, PI_REGISTRARS, PI_REGISTRARS_DECLARED_UNDER } from './lint/pi-surface.mjs'

const timerMessage = 'Timers live only in the idle scheduler, src/pi/idle-compact.ts. Do not time or defer your way out of an ordering race: fix the ordering itself (await the thing, or hand it over explicitly).'
const fsMessage = 'Files are read and written only under src/store/. Pass what you need in as a value or a function.'
const piMessage = 'Pi (@earendil-works/*) is imported only under src/pi/. Pass what you need in as a value or a function.'
const dynamicImportMessage = 'Imports are static: import() and typeof import("...") would slip past the layer rules. Write a static import from the layer that may have it.'
const moduleLoaderMessage = 'Imports are static: loading a module by name (createRequire, process.getBuiltinModule, process.mainModule) would slip past the layer rules. Write a static import from the layer that may have it.'
const nativeAddonMessage = 'Imports are static: process.dlopen loads a native addon by file name, past the layer rules. Depend on a package and import it statically.'
const importMetaMessage = 'import.meta reaches files and modules by name (import.meta.resolve, import.meta.url), past the layer rules. Pass the path or module in as a value from the layer that owns it.'
const ambientMessage = 'An ambient declaration (declare module "...", declare global) can retype what a layer imports. Fix the type where it is declared.'
const mappedTypeRenameMessage = "A mapped type with an as clause renames members, so a banned member could come back under another name, past the member bans. Write the keys out, or keep pi's names."
const adapter = 'src/pi/extension.ts'
const compactionMessage = `Only ${adapter}, the adapter, calls pi's compact member. Elsewhere, take the compact capability it builds as a parameter instead of reaching pi's context.`
const redeclaredCompactMessage = `Do not re-declare pi's compaction trigger: a member named compact outside ${adapter} is a second way to compact. Take the capability the adapter builds as a parameter and name it for what it does.`
const registrarMessage = `Only ${adapter}, the adapter, registers with pi (${PI_REGISTRARS.join(', ')}): each hands pi's raw context to a callback. Take the port the adapter builds from it instead.`
const piImportMessage = `Outside ${adapter}, import from @earendil-works/* only the names listed in lint/pi-surface.mjs; none of them carries pi's raw context. Take a port from the adapter instead.`
const windowProducer = 'src/pi/model-window.ts'
const windowBrandMessage = `The ContextWindow brand is made only by ${windowProducer} (readContextWindow): a type predicate, an assertion signature or a generic predicate called with it makes the brand out of any number. Take a ContextWindow as a parameter, or call readContextWindow on the pi model.`
const processMessage = 'process is read only under src/store/: passing the object around reaches members the member bans cannot see (process.report, process.loadEnvFile). Take the value you need as a parameter.'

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

const nodeTypes = '/node_modules/@types/node/'
const processTypes = `${nodeTypes}process.d.ts`

// The fs-message bans are the process members that read or write a file by name (process.report writes one at a path its settings name): only src/store/ may reach them.
const memberBans = ({ fs = true } = {}) => ['error', {
  bans: [
    { name: 'compact', declaredUnder: PI_PACKAGE_DECLARED_UNDER, message: compactionMessage, redeclaredMessage: redeclaredCompactMessage, except: [adapter] },
    ...PI_REGISTRARS.map(name => ({ name, declaredUnder: PI_REGISTRARS_DECLARED_UNDER, message: registrarMessage, except: [adapter] })),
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

const globalBans = ({ banProcess = true } = {}) => ['error',
  ...bannedGlobals.flatMap(({ names, message }) => names.map(name => ({ name, message }))),
  ...banProcess ? [{ name: 'process', message: processMessage }] : [],
]

const local = { rules: { 'banned-members': bannedMembers, 'layer-imports': layerImports, 'no-unlisted-comments': noUnlistedComments, 'no-stacked-doc-blocks': noStackedDocBlocks, 'pi-imports': piImports, 'window-brand': windowBrand } }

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
      'local/pi-imports': ['error', { allowed: PI_ALLOWED_IMPORTS, message: piImportMessage, except: [adapter] }],
      'local/window-brand': ['error', { symbol: 'windowBrand', declaredUnder: '/src/core/config-resolve.ts', message: windowBrandMessage, except: [windowProducer] }],
      'no-restricted-globals': globalBans(),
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
      '@typescript-eslint/no-unsafe-type-assertion': 'error',
    },
  },
  {
    files: ['src/store/**/*.{ts,tsx,mts,cts}'],
    rules: {
      'local/banned-members': memberBans({ fs: false }),
      'no-restricted-globals': globalBans({ banProcess: false }),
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
