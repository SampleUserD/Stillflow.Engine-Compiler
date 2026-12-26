import { types } from '@babel/core'
import { EdgeKind, GraphMutator, GraphNodeId } from '@/core/graph'
import { Rule } from '@/core/rule'
import {
  HirAttribute,
  HirComponentCallProps,
  HirElementProps,
  HirForProps,
  HirScopeProps,
  HirSymbolProps,
} from './types'
import { ReactivePathTrie } from './reactive-path-trie'

const EDGE_KINDS_TO_REMAP: readonly EdgeKind[] = ['reads', 'writes', 'binds_to', 'captures']

export interface InlineContext {
  /** Таблица префиксных деревьев масок для каждого контекста ($root / $self) */
  readonly pathTries: Map<GraphNodeId, ReactivePathTrie>
}

export function createInlineComponentRule(inlineCtx: InlineContext): Rule<'hir.ComponentCall'> {
  return new Rule<'hir.ComponentCall'>({
    name: 'InlineComponentCall',
    description: 'Разворачивает нерекурсивный вызов компонента (Zero-Copy при первом вызове и клонирование при повторных)',
    targetKind: 'hir.ComponentCall',
    inputInvariants: [],
    outputInvariants: [],

    when: (node, graph) => {
      const calleeId = graph.getTargetsOf(node.id, 'binds_to')[0]
      if (!calleeId) return false

      const callee = graph.get(calleeId)
      if (!callee || callee.kind !== 'hir.Symbol') return false

      const props = callee.props as HirSymbolProps & { isComponent?: boolean; isRecursive?: boolean }
      // Инлайним только компоненты, не помеченные как рекурсивные
      return Boolean(props.isComponent) && !props.isRecursive
    },

    apply: (callNode, ctx) => {
      const callProps = callNode.props as HirComponentCallProps
      const calleeId = ctx.getTargetsOf(callNode.id, 'binds_to')[0]
      const callee = ctx.get(calleeId)!
      const calleeProps = callee.props as HirSymbolProps & {
        inlineCount?: number
        bodyScopeId?: GraphNodeId
      }

      const bodyScopeId = calleeProps.bodyScopeId

      if (!bodyScopeId) {
        throw new Error(`[InlineComponentCall] Component "${calleeProps.name}" has no bodyScopeId`)
      }

      const bodyScope = ctx.get(bodyScopeId)!
      const scopeProps = bodyScope.props as HirScopeProps & {
        params?: readonly GraphNodeId[]
        locals?: readonly GraphNodeId[]
        childrenParamId?: GraphNodeId
      }

      const params = scopeProps.params ?? []
      const locals = scopeProps.locals ?? []

      if (callProps.argsAst.length > params.length) {
        throw new Error(
          `[InlineComponentCall] Too many arguments for "${calleeProps.name}": expected ${params.length}, got ${callProps.argsAst.length}`
        )
      }

      const callCount = Array.from(ctx.getNodesByKind('hir.ComponentCall')).filter(c => ctx.getTargetsOf(c.id, 'binds_to')[0] === calleeId).length
      const inlineCount = calleeProps.inlineCount ?? 0
      const isSingleCall = inlineCount === 0 && callCount === 1

      const remap = new Map<GraphNodeId, GraphNodeId>()

      const parentId = ctx.getParentOf(callNode.id)

      if (!parentId) {
        throw new Error(`[InlineComponentCall] Call node #${callNode.id} has no parent`)
      }

      // 1. Подготавливаем символы параметров и локалов (Zero-Copy или клонирование)
      const prepareSymbol = (oldSymId: GraphNodeId): GraphNodeId => {
        if (isSingleCall) return oldSymId

        const oldSym = ctx.get(oldSymId)!
        const cloned = ctx.add('HIR', 'hir.Symbol', { ...(oldSym.props as HirSymbolProps) })
        remap.set(oldSymId, cloned.id)

        // Переносим ветку битовых масок в ReactivePathTrie для нового экземпляра символа
        for (const trie of inlineCtx.pathTries.values()) {
          trie.cloneSymbolTree(oldSymId, cloned.id)
        }

        // Копируем рёбра reads самого символа (если он вычисляемый)
        for (const depId of ctx.getTargetsOf(oldSymId, 'reads')) {
          ctx.link(cloned.id, remap.get(depId) ?? depId, 'reads')
        }

        return cloned.id
      }

      const activeParams = params.map(prepareSymbol)

      for (const localId of locals) {
        prepareSymbol(localId)
      }

      // 1.1. Клонируем реактивные переменные компонента ($define($self, ...)) и переносим в родительский hir.Scope
      // 1.1. Клонируем реактивные переменные компонента ($define($self, ...)) и перепривязываем к контексту родителя
      let curScopeId: GraphNodeId | undefined = parentId
      let parentCtxId: GraphNodeId | undefined

      while (curScopeId !== undefined) {
        const sNode = ctx.get(curScopeId)
        const cId = (sNode?.props as { contextSymbolId?: GraphNodeId } | undefined)?.contextSymbolId

        if (cId !== undefined) {
          parentCtxId = cId
          break
        }

        curScopeId = ctx.getParentOf(curScopeId)
      }

      const targetScopeId = curScopeId ?? parentId

      for (const childId of [...ctx.getChildrenOf(bodyScopeId)]) {
        const child = ctx.get(childId)

        if (child?.kind === 'hir.Symbol' && (child.props as HirSymbolProps).kind === 'reactive_var') {
          const symId = prepareSymbol(childId)
          ctx.appendNode(targetScopeId, symId)

          if (parentCtxId !== undefined) {
            for (const oldCtx of [...ctx.getTargetsOf(symId, 'binds_to')]) {
              ctx.unlink(symId, oldCtx, 'binds_to')
            }

            ctx.link(symId, parentCtxId, 'binds_to')
          }
        }
      }

      // 2. Связываем переданные аргументы вызова с параметрами компонента
      for (let i = 0; i < activeParams.length; i++) {
        const paramId = activeParams[i]
        const argAst = callProps.argsAst[i] ?? types.identifier('undefined')

        // Сбрасываем старые reads-связи параметра (если были от предыдущего Zero-Copy) и вешаем зависимости аргумента
        for (const oldDep of ctx.getTargetsOf(paramId, 'reads')) {
          ctx.unlink(paramId, oldDep, 'reads')
        }

        // Все внешние символы, которые читал сам узел вызова <Comp a={x} />, становятся зависимостями параметра
        const argDeps = (callProps as HirComponentCallProps & { argDeps?: readonly (readonly GraphNodeId[])[] }).argDeps?.[i] ?? []
        for (const depId of argDeps) {
          ctx.link(paramId, depId, 'reads')
        }

        ctx.patch<HirSymbolProps>(paramId, {
          kind: 'binding',
          initAst: argAst,
          isTainted: argDeps.some((id) => (ctx.get(id)?.props as HirSymbolProps | undefined)?.isTainted === true),
        })
      }

      // 3. Обрабатываем дочерний JSX (<Comp><span>...</span></Comp>), если у компонента есть параметр children
      const passedChildren = [...ctx.getChildrenOf(callNode.id)]

      if (scopeProps.childrenParamId !== undefined) {
        const targetChildrenSym = isSingleCall ? scopeProps.childrenParamId : prepareSymbol(scopeProps.childrenParamId)
        // Привязываем переданный JSX как дочерние узлы символа children (для вставки в {children})
        for (const childId of passedChildren) {
          ctx.appendNode(targetChildrenSym, childId)
        }
      }

      // 4. Вставляем тело компонента на место вызова <Comp />
      const rootTemplateChildren = [...ctx.getChildrenOf(bodyScopeId)].filter(id => ctx.get(id)?.kind !== 'hir.Symbol')


      if (isSingleCall) {
        // Zero-Copy: переносим готовые узлы прямо перед callNode
        for (const childId of rootTemplateChildren) {
          ctx.insertBefore(parentId, childId, callNode.id)
        }
        // Отвязываем скоуп-контейнер, так как его содержимое переехало
        ctx.remove(bodyScopeId)
      } else {
        // Клонирование: рекурсивно дублируем поддерево с переназначением всех ID и рёбер
        for (const childId of rootTemplateChildren) {
          const clonedRootId = cloneSubtree(childId, remap, inlineCtx, ctx)
          ctx.insertBefore(parentId, clonedRootId, callNode.id)
        }
      }

      // 5. Фиксируем счётчик инлайнов и удаляем сам узел вызова
      ctx.patch(calleeId, { inlineCount: inlineCount + 1 })
      ctx.remove(callNode.id)
    },
  })
}

/**
 * Рекурсивно клонирует HIR-поддерево в GraphStore при повторном инлайнинге компонента.
 * Автоматически перенастраивает зависимости (deps), локальные $(...) скоупы и все рёбра графа.
 */
function cloneSubtree(
  sourceId: GraphNodeId,
  remap: Map<GraphNodeId, GraphNodeId>,
  inlineCtx: InlineContext,
  ctx: GraphMutator
): GraphNodeId {
  const existing = remap.get(sourceId)
  if (existing !== undefined) return existing

  const src = ctx.get(sourceId)
  if (!src) throw new Error(`cloneSubtree: node #${sourceId} not found`)

  // 1. Клонируем props с учётом переименованных символов (remap)
  let nextProps: Record<string, unknown> = { ...(src.props as Record<string, unknown>) }

  if (src.kind === 'hir.Element') {
    const elProps = src.props as HirElementProps
    const remappedAttrs: HirAttribute[] = elProps.attributes.map((attr) => ({
      ...attr,
      deps: attr.deps.map((d) => remap.get(d) ?? d),
    }))
    nextProps = { ...elProps, attributes: remappedAttrs }
  } else if (src.kind === 'hir.For') {
    const forProps = src.props as HirForProps
    // Переменные цикла (item, index) уникальны для каждой итерации клона
    const newItemId = cloneSymbolNode(forProps.itemSymbolId, remap, inlineCtx, ctx)
    const newIndexId = forProps.indexSymbolId
      ? cloneSymbolNode(forProps.indexSymbolId, remap, inlineCtx, ctx)
      : undefined
    nextProps = { ...forProps, itemSymbolId: newItemId, indexSymbolId: newIndexId }
  } else if (src.kind === 'hir.Scope') {
    // Если внутри компонента был локальный реактивный скоуп $(...), клонируем его ReactivePathTrie
    const srcTrie = inlineCtx.pathTries.get(sourceId)

    if (srcTrie) {
      // Сам узел скоупа создадим ниже и сразу запишем ему клон Trie
    }
  }

  // 2. Создаём новый узел в графе
  const clonedNode = ctx.add(src.level, src.kind, nextProps)
  remap.set(sourceId, clonedNode.id)

  if (src.kind === 'hir.Scope') {
    const srcTrie = inlineCtx.pathTries.get(sourceId)

    if (srcTrie) {
      inlineCtx.pathTries.set(clonedNode.id, srcTrie.clone())
    }
  }

  // 3. Рекурсивно клонируем структурных детей ('child') и ветки ('branch')
  for (const childId of ctx.getChildrenOf(sourceId)) {
    const clonedChildId = cloneSubtree(childId, remap, inlineCtx, ctx)

    ctx.appendNode(clonedNode.id, clonedChildId)
  }

  for (const branchId of ctx.getTargetsOf(sourceId, 'branch')) {
    const clonedBranchId = cloneSubtree(branchId, remap, inlineCtx, ctx)

    ctx.link(clonedNode.id, clonedBranchId, 'branch')
  }

  // 4. Переподключаем семантические рёбра (reads, writes, binds_to, captures)
  for (const edgeKind of EDGE_KINDS_TO_REMAP) {
    for (const targetId of ctx.getTargetsOf(sourceId, edgeKind)) {
      const mappedTarget = remap.get(targetId) ?? targetId

      ctx.link(clonedNode.id, mappedTarget, edgeKind)
    }
  }

  return clonedNode.id
}

function cloneSymbolNode(
  symId: GraphNodeId,
  remap: Map<GraphNodeId, GraphNodeId>,
  inlineCtx: InlineContext,
  ctx: GraphMutator
): GraphNodeId {
  const existing = remap.get(symId)
  if (existing !== undefined) return existing

  const src = ctx.get(symId)!
  const cloned = ctx.add('HIR', 'hir.Symbol', { ...(src.props as HirSymbolProps) })
  remap.set(symId, cloned.id)

  for (const trie of inlineCtx.pathTries.values()) {
    trie.cloneSymbolTree(symId, cloned.id)
  }

  return cloned.id
}
