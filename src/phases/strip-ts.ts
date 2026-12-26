import { types } from '@babel/core'

const TS_EXPRESSION_WRAPPERS = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
])

/**
 * Рекурсивно разворачивает TS-обёртки вокруг выражений (as, satisfies, !, <T>x, fn<T>)
 * и очищает все typeAnnotation / typeParameters / typeArguments в AST.
 */
export function stripTypeScriptFromAst<T extends types.Node>(root: T): T {
  const unwrapExpr = (node: types.Node): types.Node => {
    let cur = node

    while (TS_EXPRESSION_WRAPPERS.has(cur.type)) {
      cur = (cur as unknown as { expression: types.Node }).expression
    }

    return cur
  }

  const cleanNode = (node: types.Node): void => {
    const rec = node as unknown as Record<string, unknown>

    // Удаляем все аннотации типов и дженерики на текущем узле
    if ('typeAnnotation' in rec) delete rec.typeAnnotation
    if ('typeParameters' in rec) delete rec.typeParameters
    if ('typeArguments' in rec) delete rec.typeArguments
    if ('returnType' in rec) delete rec.returnType
    if ('accessibility' in rec) delete rec.accessibility
    if ('readonly' in rec && node.type !== 'ObjectProperty') delete rec.readonly
    if ('optional' in rec && node.type === 'Identifier') delete rec.optional
    if ('definite' in rec) delete rec.definite

    // Если это TSParameterProperty (constructor(public x: number)), разворачиваем в parameter
    if (node.type === 'TSParameterProperty') {
      const param = rec.parameter as types.Node
      cleanNode(param)
      return
    }

    // Фильтруем чисто TS-инструкции из блоков и списков инструкций
    if (Array.isArray(rec.body)) {
      rec.body = (rec.body as types.Node[]).filter(
        (stmt) =>
          !stmt.type.startsWith('TS') ||
          stmt.type === 'TSModuleDeclaration'
      )
    }

    // Обходим всех детей узла, разворачивая TS-обёртки выражений на месте
    for (const key of types.VISITOR_KEYS[node.type] ?? []) {
      const val = rec[key]
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          const item = val[i]
          if (types.isNode(item)) {
            const unwrapped = unwrapExpr(item)
            val[i] = unwrapped
            cleanNode(unwrapped)
          }
        }
      } else if (types.isNode(val)) {
        const unwrapped = unwrapExpr(val)
        rec[key] = unwrapped
        cleanNode(unwrapped)
      }
    }
  }

  const top = unwrapExpr(root) as T

  cleanNode(top)

  return top
}
