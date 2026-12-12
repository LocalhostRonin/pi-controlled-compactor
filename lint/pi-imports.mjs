import path from 'node:path'

const PI_PACKAGE = /^@earendil-works\//

const importedName = specifier => specifier.imported.type === 'Identifier' ? specifier.imported.name : String(specifier.imported.value)
const exportedLocalName = specifier => specifier.local.type === 'Identifier' ? specifier.local.name : String(specifier.local.value)

export default {
  meta: {
    type: 'problem',
    schema: [{
      type: 'object',
      properties: {
        allowed: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
        message: { type: 'string', minLength: 1 },
        except: { type: 'array', items: { type: 'string' } },
      },
      required: ['allowed', 'message'],
      additionalProperties: false,
    }],
    messages: { banned: '{{message}}' },
  },
  create(context) {
    const file = path.relative(context.cwd, context.filename).split(path.sep).join('/')
    const { allowed, message, except = [] } = context.options[0]
    if (except.includes(file)) return {}
    const report = node => context.report({ node, messageId: 'banned', data: { message } })
    const permits = (source, name) => Object.hasOwn(allowed, source) && allowed[source].includes(name)

    const fromSource = (source, specifiers, node) => {
      if (typeof source !== 'string' || !PI_PACKAGE.test(source)) return
      if (specifiers.length === 0) return report(node)
      for (const specifier of specifiers) {
        if (specifier.type === 'ImportSpecifier' && permits(source, importedName(specifier))) continue
        if (specifier.type === 'ExportSpecifier' && permits(source, exportedLocalName(specifier))) continue
        report(specifier)
      }
    }

    return {
      ImportDeclaration: node => fromSource(node.source.value, node.specifiers, node),
      ExportNamedDeclaration: node => { if (node.source !== null) fromSource(node.source.value, node.specifiers, node) },
      ExportAllDeclaration: node => fromSource(node.source.value, [node], node),
      TSImportEqualsDeclaration: node => {
        if (node.moduleReference.type === 'TSExternalModuleReference' && PI_PACKAGE.test(String(node.moduleReference.expression.value))) report(node)
      },
    }
  },
}
