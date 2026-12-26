import { types } from '@babel/core'
import { GraphNodeId } from '@/core/graph'

/** Цепочка доступа к свойству: [корневой GraphNodeId символа, 'propA', 'propB', ...] */
export type AccessPath = readonly [GraphNodeId, ...string[]]

export type SymbolResolver = (name: string) => GraphNodeId | undefined

export class PathTrieNode {
  public ownBit = 0
  public readonly children = new Map<string, PathTrieNode>()

  public clone(): PathTrieNode {
    const copy = new PathTrieNode()

    copy.ownBit = this.ownBit

    for (const [seg, child] of this.children) {
      copy.children.set(seg, child.clone())
    }

    return copy
  }
}

export class ReactivePathTrie {
  private readonly _roots = new Map<GraphNodeId, PathTrieNode>()
  private _nextBit = 0

  /** Создаёт полную глубокую копию дерева (нужно при клонировании локального $(...) скоупа) */
  public clone(): ReactivePathTrie {
    const copy = new ReactivePathTrie()
    copy._nextBit = this._nextBit

    for (const [rootId, node] of this._roots) {
      copy._roots.set(rootId, node.clone())
    }

    return copy
  }

  /** Клонирует поддерево путей с oldSymId на newSymId при повторном инлайнинге компонента */
  public cloneSymbolTree(oldSymId: GraphNodeId, newSymId: GraphNodeId): void {
    const src = this._roots.get(oldSymId)

    if (!src) {
      return
    }

    this._roots.set(newSymId, src.clone())
  }

  /** Выделяет (или возвращает существующий) 31-битный флаг для мутируемого пути в $patch */
  public allocateMutationBit(path: AccessPath): number {
    const [rootSym, ...segments] = path
    let node = this._roots.get(rootSym)!

    if (!node) {
      node = new PathTrieNode()
      this._roots.set(rootSym, node)
    }

    for (const seg of segments) {
      let child = node.children.get(seg)!

      if (!child) {
        child = new PathTrieNode()
        node.children.set(seg, child)
      }

      node = child
    }

    if (node.ownBit === 0) {
      node.ownBit = 1 << (this._nextBit++ % 31)
    }

    return node.ownBit
  }

  /**
   * Вычисляет итоговую маску чтения для пути (например, user.profile.name):
   * объединяет побитовым OR биты самого узла и ВСЕХ его предков (user | user.profile | user.profile.name).
   */
  public resolveReadMask(path: AccessPath): number {
    const [rootSym, ...segments] = path
    let node = this._roots.get(rootSym)!

    if (!node) {
      return 0
    }

    let mask = node.ownBit

    for (const seg of segments) {
      const child = node.children.get(seg)

      if (!child) {
        break
      }

      node = child
      mask |= node.ownBit
    }

    return mask
  }
}

/** Снимает TS-обёртки и скобки с выражения Babel */
function unwrapExpr(node: types.Node): types.Node {
  let cur = node

  while (
    types.isTSAsExpression(cur) ||
    types.isTSSatisfiesExpression(cur) ||
    types.isTSTypeAssertion(cur) ||
    types.isTSNonNullExpression(cur) ||
    types.isTSInstantiationExpression(cur) ||
    types.isParenthesizedExpression(cur)
  ) {
    cur = cur.expression
  }

  return cur
}

/**
 * Извлекает статический префикс пути из Babel AST:
 * user.profile.name -> [GraphNodeId(user), 'profile', 'name']
 * user.items[i].title -> [GraphNodeId(user), 'items'] (сбрасывает хвост на динамическом индексе)
 */
export function extractAccessPath(node: types.Node, resolveSymbol: SymbolResolver): AccessPath | null {
  const segments: string[] = []
  let current = unwrapExpr(node)

  while (types.isMemberExpression(current) || types.isOptionalMemberExpression(current)) {
    if (!current.computed && types.isIdentifier(current.property)) {
      segments.unshift(current.property.name)
      current = unwrapExpr(current.object)
    } else if (
      current.computed &&
      (types.isStringLiteral(current.property) || types.isNumericLiteral(current.property))
    ) {
      segments.unshift(String(current.property.value))
      current = unwrapExpr(current.object)
    } else {
      // Встретился динамический ключ a[i] — сбрасываем накопленный хвост и поднимаемся к корню
      segments.length = 0
      current = unwrapExpr(current.object)
    }
  }

  if (types.isIdentifier(current)) {
    const symId = resolveSymbol(current.name)

    if (symId !== undefined) {
      return [symId, ...segments]
    }
  }

  return null
}

/**
 * Извлекает все мутируемые пути из второго аргумента $patch($self, expr):
 * - user.name = 'A'     -> [[user, 'name']]
 * - count++             -> [[count]]
 * - items.push(newItem) -> [[items]]
 */
export function extractMutatedPaths(expr: types.Expression, resolveSymbol: SymbolResolver): AccessPath[] {
  const unwrapped = unwrapExpr(expr)

  if (types.isAssignmentExpression(unwrapped)) {
    const path = extractAccessPath(unwrapped.left, resolveSymbol)
    return path ? [path] : []
  }

  if (types.isUpdateExpression(unwrapped)) {
    const path = extractAccessPath(unwrapped.argument, resolveSymbol)
    return path ? [path] : []
  }

  if (types.isCallExpression(unwrapped)) {
    const path = extractAccessPath(unwrapped.callee, resolveSymbol)
    // Для вызовов вроде items.push(x) отрезаем имя метода и берем сам объект items
    if (path && path.length > 1) {
      return [[path[0]]]
    }

    return path ? [path] : []
  }

  return []
}

/**
 * Собирает все пути чтения (AccessPath) из произвольного JSX-выражения
 * (например, `{user.name + ' (' + stats.count + ')'}`), чтобы вычислить его общую маску чтения.
 */
export function collectReadPaths(expr: types.Expression, resolveSymbol: SymbolResolver): AccessPath[] {
  const results: AccessPath[] = []

  const walk = (node: types.Node): void => {
    const cur = unwrapExpr(node)

    if (types.isMemberExpression(cur) || types.isOptionalMemberExpression(cur) || types.isIdentifier(cur)) {
      const path = extractAccessPath(cur, resolveSymbol)

      if (path) {
        results.push(path)
        return // Не спускаемся глубже в object, так как весь путь уже извлечён
      }
    }

    for (const key of types.VISITOR_KEYS[cur.type] ?? []) {
      const val = (cur as unknown as Record<string, unknown>)[key]

      if (Array.isArray(val)) {
        for (const item of val) {
          if (types.isNode(item)) {
            walk(item)
          }
        }
      } else if (types.isNode(val)) {
        walk(val)
      }
    }
  }

  walk(expr)

  return results
}
