import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'

const timerMessage = 'Timers live only in the idle scheduler, src/idle-compact.ts. Do not time or defer your way out of an ordering race: fix the ordering itself (await the thing, or hand it over explicitly).'

const timersModules = ['node:timers', 'timers', 'node:timers/promises', 'timers/promises']
const timersModule = `/^(${timersModules.join('|').replaceAll('/', '\\/')})$/`

const deferral = (names, outside = '') => {
  const name = `/^(${names.join('|')})$/`
  return {
    selector: `:matches(Identifier[name=${name}], MemberExpression[computed=true] > Literal[value=${name}], MemberExpression[computed=true] > TemplateLiteral > TemplateElement[value.raw=${name}])${outside}`,
    message: timerMessage,
  }
}

const dynamicTimersImport = {
  selector: `ImportExpression > Literal.source[value=${timersModule}], ImportExpression > TemplateLiteral.source > TemplateElement[value.raw=${timersModule}]`,
  message: timerMessage,
}

const timersNameArgument = {
  selector: `CallExpression > Literal[value=${timersModule}], CallExpression > TemplateLiteral > TemplateElement[value.raw=${timersModule}]`,
  message: timerMessage,
}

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

const unusedVars = ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }]

export default defineConfig(
  { ignores: ['dist/**', 'coverage/**', 'e2e-artifacts/**', 'scratch/**', 'node_modules/**'] },
  {
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' },
  },
  {
    files: ['src/**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      eqeqeq: 'error',
      'no-console': 'error',
      'no-restricted-syntax': [
        'error',
        deferral(deferralNames),
        dynamicTimersImport,
        timersNameArgument,
        moduleLoaders,
        abortSignalTimeout,
      ],
      'no-restricted-imports': ['error', {
        paths: timersModules.map(name => ({ name, message: timerMessage })),
      }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unused-vars': unusedVars,
      '@typescript-eslint/no-unnecessary-condition': ['error', { allowConstantLoopConditions: true }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowAny: false, allowBoolean: false, allowNullish: false, allowNumber: true, allowRegExp: false, allowNever: false }],
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
    },
  },
  {
    files: ['src/diagnostic.ts'],
    rules: { 'no-console': ['error', { allow: ['error'] }] },
  },
  {
    files: ['src/idle-compact.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        deferral(deferralNames.filter(name => name !== 'setTimeout')),
        dynamicTimersImport,
        timersNameArgument,
        moduleLoaders,
        abortSignalTimeout,
      ],
    },
  },
  {
    files: ['tests/**/*.ts', 'scripts/**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    rules: {
      eqeqeq: 'error',
      '@typescript-eslint/no-unused-vars': unusedVars,
    },
  },
  {
    files: ['**/*.mjs'],
    extends: [js.configs.recommended],
    rules: { eqeqeq: 'error' },
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        performance: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        AbortController: 'readonly',
        setImmediate: 'readonly',
        queueMicrotask: 'readonly',
        structuredClone: 'readonly',
      },
    },
  },
)
