import { generate, parseSync, types } from '@babel/core'
import { GraphNodeId, GraphView } from '@/core/graph'
import { Invariant } from '@/core/invariant'
import { Rule } from '@/core/rule'
import { RuleSet } from '@/core/rule-set'
import { Specification } from '@/core/specification'
import {
  HirElementProps,
  HirForProps,
  HirIfProps,
  HirMountProps,
  HirScopeProps,
  HirTextProps,
} from '../02-hir/types'
import {
  MirComponentCallProps,
  MirDynamicElementProps,
  MirForProps,
  MirIfProps,
  MirRawJsProps,
  MirScopeProps,
  MirSlotBindingProps,
  MirStaticTemplateProps,
  SlotTargetKind,
} from './types'
import { collectReadPaths, ReactivePathTrie, SymbolResolver } from '../02-hir/reactive-path-trie'

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
])

export interface LoweringContext {
  /** Таблица префиксных деревьев масок: contextSymbolId ($root / $self) -> ReactivePathTrie */
  readonly pathTries: ReadonlyMap<GraphNodeId, ReactivePathTrie>
  /** Резолвер имени переменной в GraphNodeId узла hir.Symbol в контексте конкретного узла */
  readonly resolveSymbolInNode: (nodeId: GraphNodeId, name: string) => GraphNodeId | undefined

  readonly compileStatement?: (ast: types.Statement, nodeId: GraphNodeId) => string
}

interface CollectedSlot {
  readonly targetKind: SlotTargetKind
  readonly name?: string
  readonly exprAst: types.Expression
  readonly dataExprAst?: types.Expression
  readonly domPath: readonly number[]
  readonly deps: readonly GraphNodeId[]
}

function getStructuralParent(nodeId: GraphNodeId, graph: GraphView): GraphNodeId | undefined {
  const parent = graph.getParentOf(nodeId)
  if (parent !== undefined) return parent

  const branchOwners = graph.getSourcesOf(nodeId, 'branch')
  return branchOwners[0]
}

/** Находит ближайший родительский Scope (HIR или уже пониженный MIR) и возвращает его contextSymbolId и backend */
function findEnclosingContext(nodeId: GraphNodeId, graph: GraphView): { contextSymbolId: GraphNodeId; backend: string } {
  let cur: GraphNodeId | undefined = getStructuralParent(nodeId, graph)

  while (cur !== undefined) {
    const node = graph.get(cur)

    if (node?.kind === 'mir.Scope') {
      const p = node.props as MirScopeProps

      if (p.contextSymbolId !== undefined) {
        return { contextSymbolId: p.contextSymbolId, backend: p.backend }
      }
    }

    if (node?.kind === 'hir.Scope') {
      const p = node.props as HirScopeProps & { contextSymbolId?: GraphNodeId }

      if (p.contextSymbolId !== undefined) {
        return { contextSymbolId: p.contextSymbolId, backend: 'dom' }
      }
    }

    cur = getStructuralParent(cur, graph)
  }

  throw new Error(`[LowerHirToMir] Node #${nodeId} is not inside any reactive Scope`)
}

/** Вычисляет 31-битную маску __dirty для произвольного Babel-выражения в рамках указанного контекста */
function computeExprMask(
  expr: types.Expression,
  contextSymbolId: GraphNodeId,
  nodeId: GraphNodeId,
  loweringCtx: LoweringContext,
  graph?: GraphView
): number {
  const trie = loweringCtx.pathTries.get(contextSymbolId)
  const resolver: SymbolResolver = (name) => loweringCtx.resolveSymbolInNode(nodeId, name)
  const paths = collectReadPaths(expr, resolver)

  let mask = 0

  for (const path of paths) {
    if (graph) {
      const sym = graph.get(path[0])
      const symKind = (sym?.props as { kind?: string } | undefined)?.kind

      if (symKind === 'param') {
        mask |= 0x7fffffff
        continue
      }

      if (symKind === 'loop_var' && trie) {
        mask |= path.length > 1 ? trie.allocateMutationBit(path) : trie.allocateMutationBit([path[0]])
        continue
      }
    }

    if (trie) {
      mask |= trie.resolveReadMask(path)
    }
  }

  return mask
}

/** Классифицирует атрибут JSX (событие onclick, DOM-свойство value/checked или обычный атрибут) */
function classifyAttribute(name: string): { targetKind: SlotTargetKind; cleanName: string } {
  if (name.startsWith('sf:') && name.length > 3) {
    return { targetKind: 'sf_event', cleanName: name.slice(3).toLowerCase() }
  }

  if (name.startsWith('on') && name.length > 2) {
    return { targetKind: 'event', cleanName: name.slice(2).toLowerCase() }
  }

  if (name === 'value' || name === 'checked' || name === 'selected' || name === 'innerHTML') {
    return { targetKind: 'prop', cleanName: name }
  }

  return { targetKind: 'attr', cleanName: name }
}

function unpackSfEventTuple(expr: types.Expression): {
  fnAst: types.Expression
  dataAst?: types.Expression
} {
  if (types.isArrayExpression(expr) && expr.elements.length > 0) {
    const first = expr.elements[0]

    if (!first || !types.isExpression(first)) {
      throw new Error('[LowerHirToMir] First element of sf:* tuple must be a handler expression')
    }

    if (expr.elements.length === 1) {
      return { fnAst: first }
    }

    if (expr.elements.length === 2) {
      const second = expr.elements[1]

      if (!second || !types.isExpression(second)) {
        throw new Error('[LowerHirToMir] Second element of sf:* tuple must be an expression')
      }

      return { fnAst: first, dataAst: second }
    }

    // Если передано 3+ элементов [fn, a, b] — оборачиваем хвост в массив [a, b]
    const tail = expr.elements.slice(1).filter((el): el is types.Expression => Boolean(el && types.isExpression(el)))

    return { fnAst: first, dataAst: types.arrayExpression(tail) }
  }

  return { fnAst: expr }
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function tryExtractStaticLiteral(expr: types.Expression | null): string | boolean | null {
  if (expr === null) return true // Булев атрибут <input disabled />
  if (types.isStringLiteral(expr)) return expr.value
  if (types.isNumericLiteral(expr)) return String(expr.value)
  if (types.isBooleanLiteral(expr)) return expr.value
  return null
}

/**
 * Рекурсивно сворачивает статическое поддерево (где hasStructuralDynamics === false)
 * в единую HTML-строку и список точечных SlotBinding с точными индексами childNodes.
 */
function foldStaticElement(
  elId: GraphNodeId,
  currentPath: readonly number[],
  graph: GraphView,
  outSlots: CollectedSlot[],
  outAbsorbedIds: GraphNodeId[],
  outSiblingCounts: Record<string, number>
): string {
  const el = graph.get(elId)!
  const props = el.props as HirElementProps
  const tag = props.tag

  let attrString = String()

  for (const attr of props.attributes) {
    const { targetKind, cleanName } = classifyAttribute(attr.name)
    const staticVal = !attr.isTainted && targetKind === 'attr' ? tryExtractStaticLiteral(attr.valueAst) : null

    if (staticVal !== null) {
      if (staticVal === true) {
        attrString += ` ${cleanName}`
      } else if (staticVal !== false) {
        attrString += ` ${cleanName}="${escapeHtmlAttr(String(staticVal))}"`
      }
    } else if (attr.valueAst !== null) {
      if (targetKind === 'sf_event') {
        const { fnAst, dataAst } = unpackSfEventTuple(attr.valueAst)
        outSlots.push({
          targetKind,
          name: cleanName,
          exprAst: fnAst,
          dataExprAst: dataAst,
          domPath: currentPath,
          deps: attr.deps,
        })
      } else if (cleanName === 'class' && attr.deps.length > 0) {
        outSlots.push({
          targetKind: 'prop',
          name: 'className',
          exprAst: attr.valueAst,
          domPath: currentPath,
          deps: attr.deps,
        })
      } else {
        outSlots.push({
          targetKind,
          name: cleanName,
          exprAst: attr.valueAst,
          domPath: currentPath,
          deps: attr.deps,
        })
      }
    }
  }

  if (VOID_HTML_TAGS.has(tag.toLowerCase())) {
    return `<${tag}${attrString}>`
  }

  let innerHtml = String()
  let domChildIndex = 0
  let prevWasTextNode = false

  for (const childId of graph.getChildrenOf(elId)) {
    const child = graph.get(childId)

    if (!child) continue

    outAbsorbedIds.push(childId)

    if (child.kind === 'hir.Element') {
      prevWasTextNode = false
      innerHtml += foldStaticElement(
        childId,
        [...currentPath, domChildIndex],
        graph,
        outSlots,
        outAbsorbedIds,
        outSiblingCounts
      )
      domChildIndex++
      continue
    }

    if (child.kind === 'hir.Text') {
      const textProps = child.props as HirTextProps
      const staticText = !textProps.isTainted ? tryExtractStaticLiteral(textProps.exprAst) : null

      // Если предыдущий узел в DOM тоже был текстовым, вставляем комментарий-разделитель <!---->,
      // чтобы браузер не слил два TextNode в один и не сбил индексы childNodes[i]!
      if (prevWasTextNode) {
        innerHtml += '<!---->'
        domChildIndex++
      }

      if (staticText !== null && typeof staticText !== 'boolean') {
        innerHtml += escapeHtmlText(String(staticText))
      } else {
        // Вставляем пробел-заглушку, чтобы браузер гарантированно создал пустой TextNode в childNodes[domChildIndex]
        innerHtml += ' '

        outSlots.push({
          targetKind: 'text',
          exprAst: textProps.exprAst,
          domPath: [...currentPath, domChildIndex],
          deps: graph.getTargetsOf(childId, 'reads'),
        })
      }

      prevWasTextNode = true
      domChildIndex++
    }
  }

  outSiblingCounts[currentPath.join('.')] = domChildIndex

  return `<${tag}${attrString}>${innerHtml}</${tag}>`
}

export function createHirToMirStage(loweringCtx: LoweringContext): { pass: RuleSet; spec: Specification } {
  // 1. Понижение Scope: hir.Scope -> mir.Scope
  const LowerScopeRule = new Rule<'hir.Scope'>({
    name: 'LowerHirScope',
    description: 'Переводит реактивный или структурный HIR-скоуп в MIR-скоуп',
    targetKind: 'hir.Scope',
    inputInvariants: [],
    outputInvariants: [],
    when: () => true,
    apply: (node, ctx) => {
      const props = node.props as HirScopeProps & {
        contextSymbolId?: GraphNodeId
        params?: readonly GraphNodeId[]
      }

      const contextSymbolId = props.contextSymbolId ?? findEnclosingContext(node.id, ctx).contextSymbolId

      const children = [...ctx.getChildrenOf(node.id)]
      const mirScope = ctx.add<string, MirScopeProps & { params?: readonly GraphNodeId[] }>('MIR', 'mir.Scope', {
        scopeKind: props.scopeKind,
        backend: 'dom',
        contextSymbolId,
        params: props.params,
      })

      // Если это скоуп рекурсивного компонента — обновляем bodyScopeId в его hir.Symbol
      if (props.scopeKind === 'component') {
        for (const sym of ctx.getNodesByKind('hir.Symbol')) {
          if ((sym.props as { bodyScopeId?: GraphNodeId }).bodyScopeId === node.id) {
            ctx.patch(sym.id, { bodyScopeId: mirScope.id })
          }
        }
      }

      ctx.replace(node.id, mirScope.id)

      for (const childId of children) {
        ctx.appendNode(mirScope.id, childId)
      }
    },
  })

  const LowerRawJsRule = new Rule<'hir.RawJs'>({
    name: 'LowerHirRawJs',
    description: 'Переносит произвольный JS-код уровня модуля (hir.RawJs) в MIR с переименованием символов',
    targetKind: 'hir.RawJs',
    inputInvariants: [],
    outputInvariants: [],
    when: () => true,
    apply: (node, ctx) => {
      const props = node.props as { stmtAst?: types.Statement; ast?: types.Statement; code?: string }
      let rawAst = props.stmtAst ?? props.ast

      // Если в hir.RawJs лежит только строка props.code — парсим её через @babel/core для реврайта идентификаторов
      if (!rawAst && props.code) {
        const fileAst = parseSync(props.code, {
          sourceType: 'module',
          parserOpts: { plugins: ['typescript', 'jsx'] },
        })

        if (fileAst && fileAst.program.body.length > 0) {
          rawAst = fileAst.program.body[0]
        }
      }

      const code =
        rawAst && loweringCtx.compileStatement
          ? loweringCtx.compileStatement(rawAst, node.id)
          : (props.code ?? '')

      const mirRaw = ctx.add<string, MirRawJsProps>('MIR', 'mir.RawJs', { code })
      ctx.replace(node.id, mirRaw.id)
    },
  })

  const LowerExternalImportRule = new Rule<'hir.Import'>({
    name: 'LowerExternalImport',
    description: 'Переносит внешние импорты hir.Import в mir.Import',
    targetKind: 'hir.Import',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => (node.props as { status?: string }).status === 'external',
    apply: (node, ctx) => {
      const props = node.props as {
        source?: string
        specifier?: string
        importedName?: string
        localName?: string
      }

      const mirImp = ctx.add('MIR', 'mir.Import', {
        specifier: props.specifier ?? props.source ?? '',
        importedName: props.importedName ?? 'default',
        localName: props.localName ?? '',
      })

      ctx.replace(node.id, mirImp.id)
    },
  })

  // 2. Схлопывание статического поддерева: hir.Element (!hasStructuralDynamics) -> mir.StaticTemplate + mir.SlotBinding[]
  const FoldStaticSubtreeRule = new Rule<'hir.Element'>({
    name: 'FoldStaticSubtree',
    description: 'Запекает элемент без структурной динамики в единый mir.StaticTemplate и извлекает mir.SlotBinding',
    targetKind: 'hir.Element',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => !(node.props as HirElementProps).hasStructuralDynamics,
    apply: (node, ctx) => {
      const { contextSymbolId, backend } = findEnclosingContext(node.id, ctx)

      const slots: CollectedSlot[] = []
      const absorbedIds: GraphNodeId[] = []
      const siblingCounts: Record<string, number> = {}
      const html = foldStaticElement(node.id, [], ctx, slots, absorbedIds, siblingCounts)

      const templateNode = ctx.add<string, MirStaticTemplateProps & { siblingCounts: Record<string, number> }>('MIR', 'mir.StaticTemplate', {
        html,
        backend,
        siblingCounts
      })

      // Создаём mir.SlotBinding для каждого динамического атрибута, события и текстового слота
      for (const slot of slots) {
        const dirtyMask =
          slot.targetKind === 'event' || slot.targetKind === 'sf_event'
            ? 0 // Обработчики событий вешаются один раз при mount
            : computeExprMask(slot.exprAst, contextSymbolId, node.id, loweringCtx, ctx)

        const slotNode = ctx.add<string, MirSlotBindingProps>('MIR', 'mir.SlotBinding', {
          targetKind: slot.targetKind,
          name: slot.name,
          exprAst: slot.exprAst,
          dataExprAst: slot.dataExprAst,
          dirtyMask,
          domPath: slot.domPath,
        })

        // Связываем шаблон со слотом и сохраняем Use-Def рёбра reads
        ctx.link(templateNode.id, slotNode.id, 'binds_to')

        for (const depId of slot.deps) {
          ctx.link(slotNode.id, depId, 'reads')
        }
      }

      // Заменяем корневой hir.Element на mir.StaticTemplate и удаляем все поглощённые дочерние HIR-узлы
      ctx.replace(node.id, templateNode.id)

      for (const id of absorbedIds) {
        ctx.remove(id)
      }
    },
  })

  // 3. Понижение структурно-динамического элемента: hir.Element (hasStructuralDynamics) -> mir.DynamicElement
  const LowerDynamicElementRule = new Rule<'hir.Element'>({
    name: 'LowerDynamicElement',
    description: 'Переводит элемент со структурной динамикой внутри в императивный mir.DynamicElement',
    targetKind: 'hir.Element',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => (node.props as HirElementProps).hasStructuralDynamics,
    apply: (node, ctx) => {
      const props = node.props as HirElementProps
      const { contextSymbolId, backend } = findEnclosingContext(node.id, ctx)
      const dynEl = ctx.add<string, MirDynamicElementProps>('MIR', 'mir.DynamicElement', {
        tag: props.tag,
        backend,
      })

      // Все атрибуты динамического элемента становятся SlotBinding с пустым domPath: []
      for (const attr of props.attributes) {
        if (attr.valueAst === null) {
          // Булев статический атрибут 
          const slotNode = ctx.add<string, MirSlotBindingProps>('MIR', 'mir.SlotBinding', {
            targetKind: 'attr',
            name: attr.name,
            exprAst: types.booleanLiteral(true),
            dirtyMask: 0,
            domPath: [],
          })
          ctx.link(dynEl.id, slotNode.id, 'binds_to')
          continue
        }
        const { targetKind, cleanName } = classifyAttribute(attr.name)
        const dirtyMask =
          targetKind === 'event' || !attr.isTainted
            ? 0
            : computeExprMask(attr.valueAst, contextSymbolId, node.id, loweringCtx, ctx)
        const slotNode = ctx.add<string, MirSlotBindingProps>('MIR', 'mir.SlotBinding', {
          targetKind,
          name: cleanName,
          exprAst: attr.valueAst,
          dirtyMask,
          domPath: [],
        })

        ctx.link(dynEl.id, slotNode.id, 'binds_to')

        for (const depId of attr.deps) {
          ctx.link(slotNode.id, depId, 'reads')
        }
      }

      // Переносим детей на mir.DynamicElement (их обработают следующие правила прохода)
      for (const childId of [...ctx.getChildrenOf(node.id)]) {
        ctx.appendNode(dynEl.id, childId)
      }

      ctx.replace(node.id, dynEl.id)
    },
  })
  // 4. Понижение одиночных текстов и  вне статических шаблонов
  const LowerStandaloneTextRule = new Rule<'hir.Text'>({
    name: 'LowerStandaloneText',
    description: 'Переводит текстовый узел вне  в mir.SlotBinding',
    targetKind: 'hir.Text',
    inputInvariants: [],
    outputInvariants: [],
    when: () => true,
    apply: (node, ctx) => {
      const props = node.props as HirTextProps
      const { contextSymbolId } = findEnclosingContext(node.id, ctx)
      const dirtyMask = props.isTainted
        ? computeExprMask(props.exprAst, contextSymbolId, node.id, loweringCtx, ctx)
        : 0
      const slotNode = ctx.add<string, MirSlotBindingProps>('MIR', 'mir.SlotBinding', {
        targetKind: 'text',
        exprAst: props.exprAst,
        dirtyMask,
        domPath: [],
      })

      for (const depId of ctx.getTargetsOf(node.id, 'reads')) {
        ctx.link(slotNode.id, depId, 'reads')
      }

      ctx.replace(node.id, slotNode.id)
    },
  })

  const LowerMountRule = new Rule<'hir.Mount'>({
    name: 'LowerHirMount',
    description: 'Переводит директиву  в mir.SlotBinding (targetKind: mount)',
    targetKind: 'hir.Mount',
    inputInvariants: [],
    outputInvariants: [],
    when: () => true,
    apply: (node, ctx) => {
      const props = node.props as HirMountProps
      const { contextSymbolId } = findEnclosingContext(node.id, ctx)
      const dirtyMask = props.isTainted
        ? computeExprMask(props.targetAst, contextSymbolId, node.id, loweringCtx, ctx)
        : 0
      const slotNode = ctx.add<string, MirSlotBindingProps>('MIR', 'mir.SlotBinding', {
        targetKind: 'mount',
        exprAst: props.targetAst,
        dirtyMask,
        domPath: [],
      })

      for (const depId of ctx.getTargetsOf(node.id, 'reads')) {
        ctx.link(slotNode.id, depId, 'reads')
      }

      ctx.replace(node.id, slotNode.id)
    },
  })

  const LowerRecursiveCallRule = new Rule<'hir.ComponentCall'>({
    name: 'LowerHirComponentCall',
    description: 'Переводит рекурсивный вызов компонента hir.ComponentCall в mir.ComponentCall',
    targetKind: 'hir.ComponentCall',
    inputInvariants: [],
    outputInvariants: [],
    when: () => true,
    apply: (node, ctx) => {
      const props = node.props as { argsAst: readonly types.Expression[] }
      const { contextSymbolId } = findEnclosingContext(node.id, ctx)
      const argMasks = props.argsAst.map((argAst) => computeExprMask(argAst, contextSymbolId, node.id, loweringCtx, ctx))

      const mirCall = ctx.add<string, MirComponentCallProps>('MIR', 'mir.ComponentCall', {
        argsAst: props.argsAst,
        argMasks,
      })

      for (const targetId of ctx.getTargetsOf(node.id, 'binds_to')) {
        ctx.link(mirCall.id, targetId, 'binds_to')
      }

      for (const depId of ctx.getTargetsOf(node.id, 'reads')) {
        ctx.link(mirCall.id, depId, 'reads')
      }

      ctx.replace(node.id, mirCall.id)
    },
  })

  // 5. Понижение директив потока управления ( и )
  const LowerIfRule = new Rule<'hir.If'>({
    name: 'LowerHirIf',
    description: 'Переводит hir.If в mir.If с вычислением битовых масок для каждого условия',
    targetKind: 'hir.If',
    inputInvariants: [],
    outputInvariants: [],
    when: () => true,
    apply: (node, ctx) => {
      const props = node.props as HirIfProps
      const { contextSymbolId } = findEnclosingContext(node.id, ctx)
      const conditionMasks = props.conditionsAst.map((condAst) =>
        props.isTainted ? computeExprMask(condAst, contextSymbolId, node.id, loweringCtx, ctx) : 0
      )
      const mirIf = ctx.add<string, MirIfProps>('MIR', 'mir.If', {
        conditionsAst: props.conditionsAst,
        conditionMasks,
        hasElse: props.hasElse,
      })

      // Переносим ветки ('branch') и зависимости ('reads')
      for (const branchId of [...ctx.getTargetsOf(node.id, 'branch')]) {
        ctx.unlink(node.id, branchId, 'branch')
        ctx.link(mirIf.id, branchId, 'branch')
      }

      for (const depId of ctx.getTargetsOf(node.id, 'reads')) {
        ctx.link(mirIf.id, depId, 'reads')
      }

      ctx.replace(node.id, mirIf.id)
    },
  })

  const LowerForRule = new Rule<'hir.For'>({
    name: 'LowerHirFor',
    description: 'Переводит hir.For в mir.For с вычислением битовой маски итерируемой коллекции',
    targetKind: 'hir.For',
    inputInvariants: [],
    outputInvariants: [],
    when: () => true,
    apply: (node, ctx) => {
      const props = node.props as HirForProps
      const { contextSymbolId } = findEnclosingContext(node.id, ctx)
      const dirtyMask = props.isTainted
        ? computeExprMask(props.iterableAst, contextSymbolId, node.id, loweringCtx, ctx)
        : 0
      const mirFor = ctx.add<string, MirForProps>('MIR', 'mir.For', {
        iterableAst: props.iterableAst,
        dirtyMask,
        itemSymbolId: props.itemSymbolId,
        indexSymbolId: props.indexSymbolId,
        keyAst: props.keyAst,
      })

      for (const childId of [...ctx.getChildrenOf(node.id)]) {
        ctx.appendNode(mirFor.id, childId)
      }

      for (const depId of ctx.getTargetsOf(node.id, 'reads')) {
        ctx.link(mirFor.id, depId, 'reads')
      }

      ctx.replace(node.id, mirFor.id)
    },
  })

  const pass = new RuleSet({
    name: 'LowerHirToMirPass',
    strategy: 'once',
    maximumIterations: 1,
    rules: [
      LowerExternalImportRule,
      LowerScopeRule,
      LowerRawJsRule,
      FoldStaticSubtreeRule,
      LowerDynamicElementRule,
      LowerStandaloneTextRule,
      LowerMountRule,
      LowerIfRule,
      LowerForRule,
      LowerRecursiveCallRule
    ],
  })
  // Спецификация: ни один HIR-узел разметки не должен выжить после понижения
  const spec = new Specification({
    name: 'PureMirSpec',
    level: 'MIR',
    graphInvariants: [
      (graph) => {
        for (const node of graph.getNodesByLevel('HIR')) {
          if (node.kind !== 'hir.Symbol') {
            return `Unlowered HIR node #${node.id} (${node.kind}) remained in graph after LowerHirToMirPass`
          }
        }

        return null
      },
    ],
    nodeInvariants: [
      new Invariant('ValidMirNode', 'Проверка корректности сгенерированных MIR-узлов', (node) => {
        if (node.kind === 'mir.StaticTemplate') {
          return (node.props as MirStaticTemplateProps).html.length > 0
        }

        if (node.kind === 'mir.SlotBinding') {
          return (node.props as MirSlotBindingProps).dirtyMask >= 0
        }

        return true
      }),
    ],
  })

  return { pass, spec }
}