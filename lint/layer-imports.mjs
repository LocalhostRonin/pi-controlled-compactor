import path from 'node:path'

const LAYERS = {
  root: { label: 'src/index.ts', imports: ['core', 'host'], packages: [] },
  core: { label: 'src/core/', imports: ['core'], packages: ['typebox', 'typebox/value'] },
  store: { label: 'src/store/', imports: ['core', 'store'], packages: ['node:fs', 'node:fs/promises', 'node:path'] },
  pi: { label: 'src/pi/', imports: ['core', 'store', 'pi'], packages: ['@earendil-works/*'] },
  host: { label: 'src/pi/extension.ts', imports: ['core', 'store', 'pi'], packages: ['@earendil-works/*'] },
}

const NAME = '[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*'
const RELATIVE = new RegExp(`^(?:\\./|(?:\\.\\./)+)(?:${NAME}/)*${NAME}$`)
const PACKAGE = new RegExp(`^(?:@${NAME}/)?${NAME}(?:/${NAME})*$`)
const NODE_BUILTIN = new RegExp(`^node:${NAME}(?:/${NAME})*$`)
const ENTRY_FILE = 'src/index.ts'
const HOST_FILE = 'src/pi/extension.ts'
const ENTRY_SPELLING = /^src\/index(?:\.js)?$/
const HOST_SPELLING = /^src\/pi\/extension(?:\.js)?$/
const LAYER_DIRECTORY = new RegExp(`^src/(${Object.keys(LAYERS).filter(name => name !== 'root' && name !== 'host').join('|')})/[^/]+$`)

const layerOf = file => file === ENTRY_FILE ? 'root' : file === HOST_FILE ? 'host' : LAYER_DIRECTORY.exec(file)?.[1] ?? null

const targetLayerOf = file => layerOf(ENTRY_SPELLING.test(file) ? ENTRY_FILE : HOST_SPELLING.test(file) ? HOST_FILE : file)

const isPlain = specifier => RELATIVE.test(specifier) || PACKAGE.test(specifier) || NODE_BUILTIN.test(specifier)

const isRelative = specifier => specifier.startsWith('./') || specifier.startsWith('../')

const allowsPackage = (layer, specifier) => LAYERS[layer].packages.some(
  allowed => allowed.endsWith('/*') ? specifier.startsWith(allowed.slice(0, -1)) : specifier === allowed,
)

const list = items => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`

const allowedText = layer => list([...LAYERS[layer].imports.map(name => LAYERS[name].label), ...LAYERS[layer].packages])

const judge = (from, file, specifier) => {
  if (from === null) return { messageId: 'unplaced', data: { file } }
  if (!isPlain(specifier)) return { messageId: 'spelling', data: { specifier } }

  const relative = isRelative(specifier)
  const target = relative ? targetLayerOf(path.posix.join(path.posix.dirname(file), specifier)) : null
  const allowed = relative ? target !== null && LAYERS[from].imports.includes(target) : allowsPackage(from, specifier)
  if (allowed) return null

  if (target === 'host') return { messageId: 'adapter', data: { from: LAYERS[from].label, file: HOST_FILE } }
  const targetText = !relative ? 'a package' : target === null ? 'a file in no layer' : LAYERS[target].label
  return { messageId: 'forbidden', data: { from: LAYERS[from].label, allowed: allowedText(from), specifier, target: targetText } }
}

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      spelling: 'Write the import in plain form: "{{specifier}}" is not. A relative path starts with ./ or ../ (and steps up only in that leading run), and each segment holds letters, digits, _, - and inner dots only. A package is a plain name or node:name. The layer check judges where an import points and cannot place any other spelling.',
      forbidden: '{{from}} may import only {{allowed}}, but "{{specifier}}" points at {{target}}.',
      adapter: '{{from}} may not import {{file}}: it is the adapter, the one file that registers with pi and names pi\'s raw contexts, and only src/index.ts imports it.',
      unplaced: '{{file}} is in no layer, so it may import nothing. Source files live in src/core/, src/store/ or src/pi/, or are src/index.ts.',
    },
  },
  create(context) {
    const file = path.relative(context.cwd, context.filename).split(path.sep).join('/')
    const from = layerOf(file)

    const check = node => {
      const verdict = judge(from, file, node.value)
      if (verdict !== null) context.report({ node, ...verdict })
    }

    return {
      ImportDeclaration: node => check(node.source),
      ExportAllDeclaration: node => check(node.source),
      ExportNamedDeclaration: node => { if (node.source !== null) check(node.source) },
      TSImportEqualsDeclaration: node => { if (node.moduleReference.type === 'TSExternalModuleReference') check(node.moduleReference.expression) },
    }
  },
}
