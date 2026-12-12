import path from 'node:path'
import ts from 'typescript'

const MEMBER_KINDS = new Set([
  ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
])

const declares = ban => declaration =>
  MEMBER_KINDS.has(declaration.kind)
  && declaration.name !== undefined
  && ts.isIdentifier(declaration.name)
  && declaration.name.text === ban.name
  && declaration.getSourceFile().fileName.includes(ban.declaredUnder)

const literalNames = (checker, expression) => {
  const type = checker.getTypeAtLocation(expression)
  const bound = checker.getBaseConstraintOfType(type) ?? type
  return (bound.isUnion() ? bound.types : [bound]).filter(t => t.isStringLiteral()).map(t => t.value)
}

const DECLARATION_TYPES = new Set([
  'TSPropertySignature',
  'TSMethodSignature',
  'PropertyDefinition',
  'MethodDefinition',
  'AccessorProperty',
  'TSAbstractPropertyDefinition',
  'TSAbstractMethodDefinition',
  'TSAbstractAccessorProperty',
])

export default {
  meta: {
    type: 'problem',
    schema: [{
      type: 'object',
      properties: {
        bans: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', minLength: 1 },
              declaredUnder: { type: 'string', minLength: 1 },
              message: { type: 'string', minLength: 1 },
              redeclaredMessage: { type: 'string', minLength: 1 },
              except: { type: 'array', items: { type: 'string' } },
            },
            required: ['name', 'declaredUnder', 'message'],
            additionalProperties: false,
          },
        },
      },
      required: ['bans'],
      additionalProperties: false,
    }],
    messages: { banned: '{{message}}' },
  },
  create(context) {
    const file = path.relative(context.cwd, context.filename).split(path.sep).join('/')
    const bans = context.options[0].bans.filter(ban => !(ban.except ?? []).includes(file))
    if (bans.length === 0) return {}
    const services = context.sourceCode.parserServices
    if (!services.program) throw new Error('local/banned-members needs type information: lint these files with parserOptions.projectService')
    const checker = services.program.getTypeChecker()
    const byName = new Map(bans.map(ban => [ban.name, ban]))
    const redeclared = new Map(bans.filter(ban => ban.redeclaredMessage !== undefined).map(ban => [ban.name, ban.redeclaredMessage]))

    // A member that no source declares is one a mapped type (Record<"compact", F>) made: a second way to reach the banned member.
    const violated = symbol => {
      const ban = byName.get(symbol?.name)
      if (ban === undefined) return undefined
      const declarations = symbol.declarations ?? []
      if (declarations.some(declares(ban))) return ban.message
      return declarations.length === 0 ? ban.redeclaredMessage : undefined
    }
    const report = (node, message) => context.report({ node, messageId: 'banned', data: { message } })
    const holderType = type => checker.getApparentType(checker.getNonNullableType(type))
    const firstViolation = (holder, names) => {
      for (const name of names) {
        const message = violated(checker.getPropertyOfType(holder, name))
        if (message !== undefined) return message
      }
      return undefined
    }
    const keyNames = (key, computed) => {
      if (computed) return literalNames(checker, services.esTreeNodeToTSNodeMap.get(key))
      if (key.type === 'Identifier') return [key.name]
      return key.type === 'Literal' ? [String(key.value)] : []
    }
    const checkDeclaration = (node, names) => {
      const message = names.map(name => redeclared.get(name)).find(found => found !== undefined)
      if (message !== undefined) report(node, message)
    }

    const declaration = node => checkDeclaration(node, keyNames(node.key, node.computed))
    const namedMessage = names => names.map(name => byName.get(name)).find(ban => ban !== undefined)?.message

    // A destructuring assignment target has no type of its own: read the source's type when the assignment is plain, and when it is not (nested, for-of) judge the keys by the banned names.
    const assignmentViolation = (tsNode, property, names) => {
      const keyNode = services.esTreeNodeToTSNodeMap.get(property.key)
      if (!property.computed && ts.isIdentifier(keyNode)) return violated(checker.getPropertySymbolOfDestructuringAssignment(keyNode))
      const assignment = tsNode.parent
      if (ts.isBinaryExpression(assignment) && assignment.left === tsNode) return firstViolation(holderType(checker.getTypeAtLocation(assignment.right)), names)
      return namedMessage(names)
    }

    return {
      MemberExpression(node) {
        const tsNode = services.esTreeNodeToTSNodeMap.get(node)
        if (ts.isPropertyAccessExpression(tsNode)) {
          const message = violated(checker.getSymbolAtLocation(tsNode.name))
          if (message !== undefined) report(node, message)
        } else if (ts.isElementAccessExpression(tsNode)) {
          const message = firstViolation(holderType(checker.getTypeAtLocation(tsNode.expression)), literalNames(checker, tsNode.argumentExpression))
          if (message !== undefined) report(node, message)
        }
      },
      ObjectPattern(node) {
        const tsNode = services.esTreeNodeToTSNodeMap.get(node)
        for (const property of node.properties) {
          if (property.type !== 'Property') continue
          const names = keyNames(property.key, property.computed)
          const message = ts.isObjectBindingPattern(tsNode)
            ? firstViolation(holderType(checker.getTypeAtLocation(tsNode)), names)
            : assignmentViolation(tsNode, property, names)
          if (message !== undefined) report(property, message)
        }
      },
      Property(node) {
        if (node.parent.type === 'ObjectExpression') declaration(node)
      },
      TSParameterProperty(node) {
        const parameter = node.parameter.type === 'AssignmentPattern' ? node.parameter.left : node.parameter
        if (parameter.type === 'Identifier') checkDeclaration(node, [parameter.name])
      },
      ...Object.fromEntries([...DECLARATION_TYPES].map(type => [type, declaration])),
    }
  },
}
