import path from 'node:path'
import ts from 'typescript'

const declaresBrand = brand => declaration =>
  ts.isPropertySignature(declaration)
  && ts.isComputedPropertyName(declaration.name)
  && ts.isIdentifier(declaration.name.expression)
  && declaration.name.expression.text === brand.symbol
  && declaration.getSourceFile().fileName.includes(brand.declaredUnder)

export default {
  meta: {
    type: 'problem',
    schema: [{
      type: 'object',
      properties: {
        symbol: { type: 'string', minLength: 1 },
        declaredUnder: { type: 'string', minLength: 1 },
        message: { type: 'string', minLength: 1 },
        except: { type: 'array', items: { type: 'string' } },
      },
      required: ['symbol', 'declaredUnder', 'message'],
      additionalProperties: false,
    }],
    messages: { forged: '{{message}}' },
  },
  create(context) {
    const file = path.relative(context.cwd, context.filename).split(path.sep).join('/')
    const { except = [], ...brand } = context.options[0]
    if (except.includes(file)) return {}
    const services = context.sourceCode.parserServices
    if (!services.program) throw new Error('local/window-brand needs type information: lint these files with parserOptions.projectService')
    const checker = services.program.getTypeChecker()
    const hasBrand = declaresBrand(brand)

    // The brand is a property keyed by a unique symbol, so a type carries it however it is aliased, renamed or combined.
    const carries = type => type.isUnionOrIntersection()
      ? type.types.some(carries)
      : checker.getPropertiesOfType(type).some(property => (property.declarations ?? []).some(hasBrand))

    const report = node => context.report({ node, messageId: 'forged', data: { message: brand.message } })

    // A predicate on a value that already has the brand (a generic that only strips undefined) makes nothing: only a call that narrows something else to it is a forgery.
    const narrowsToBrand = (signature, call) => {
      const predicate = checker.getTypePredicateOfSignature(signature)
      if (predicate?.type === undefined || !carries(predicate.type)) return false
      if (predicate.parameterIndex === undefined) return true
      const argument = call.arguments[predicate.parameterIndex]
      return argument === undefined || !checker.isTypeAssignableTo(checker.getNonNullableType(checker.getTypeAtLocation(argument)), predicate.type)
    }

    return {
      TSTypePredicate(node) {
        const declared = services.esTreeNodeToTSNodeMap.get(node).type
        if (declared !== undefined && carries(checker.getTypeFromTypeNode(declared))) report(node)
      },
      CallExpression(node) {
        const call = services.esTreeNodeToTSNodeMap.get(node)
        const signature = checker.getResolvedSignature(call)
        if (signature !== undefined && narrowsToBrand(signature, call)) report(node)
      },
      TSInstantiationExpression(node) {
        const instantiated = services.esTreeNodeToTSNodeMap.get(node)
        const signatures = checker.getTypeAtLocation(instantiated).getCallSignatures()
        if (signatures.some(signature => narrowsToBrand(signature, { arguments: [] }))) report(node)
      },
    }
  },
}
