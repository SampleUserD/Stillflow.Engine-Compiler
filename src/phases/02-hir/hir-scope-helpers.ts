import { types } from '@babel/core'
import { GraphMutator, GraphNodeId } from '@/core/graph'
import { HirSymbolProps } from './types'

export class GraphLexicalScope {
  private readonly locals = new Map<string, GraphNodeId>()

  constructor(
    private readonly ctx: GraphMutator,
    public readonly parent: GraphLexicalScope | null = null
  ) { }

  public declare(name: string, props: Omit<HirSymbolProps, 'name'>): GraphNodeId {
    const symNode = this.ctx.add<string, HirSymbolProps>('HIR', 'hir.Symbol', {
      name,
      ...props,
    })

    this.locals.set(name, symNode.id)
    return symNode.id
  }

  public bind(name: string, id: GraphNodeId): void {
    this.locals.set(name, id)
  }

  public resolve(name: string): GraphNodeId {
    const found = this.locals.get(name)
    if (found !== undefined) return found
    if (this.parent !== null) return this.parent.resolve(name)

    // Если символ не объявлен ни в одном скоупе до корня модуля -> внешний глобал (Math, console, document...)
    return this.declare(name, { kind: 'external', isTainted: false })
  }

  public child(): GraphLexicalScope {
    return new GraphLexicalScope(this.ctx, this)
  }
}

/** Собирает уникальные GraphNodeId всех символов, упоминаемых в Babel AST выражения */
export function collectDepsFromAst(node: types.Node, scope: GraphLexicalScope): GraphNodeId[] {
  const out = new Set<GraphNodeId>()

  const walk = (cur: types.Node): void => {
    if (types.isIdentifier(cur)) {
      if (cur.name !== 'undefined' && cur.name !== '$root' && cur.name !== '$self') {
        out.add(scope.resolve(cur.name))
      }

      return
    }

    // Не заходим в невычисляемые имена свойств (obj.prop -> проверяем только obj)
    if ((types.isMemberExpression(cur) || types.isOptionalMemberExpression(cur)) && !cur.computed) {
      walk(cur.object)
      return
    }

    if (types.isObjectProperty(cur) && !cur.computed) {
      walk(cur.value)
      return
    }

    for (const key of types.VISITOR_KEYS[cur.type] ?? []) {
      const val = (cur as unknown as Record<string, unknown>)[key]
      if (Array.isArray(val)) {
        for (const item of val) {
          if (types.isNode(item)) walk(item)
        }
      } else if (types.isNode(val)) {
        walk(val)
      }
    }
  }

  walk(node)

  return Array.from(out)
}
