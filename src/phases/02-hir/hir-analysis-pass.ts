import { GraphNode, GraphView } from '@/core/graph'
import { Invariant } from '@/core/invariant'
import { Rule } from '@/core/rule'
import { RuleSet } from '@/core/rule-set'
import { Specification } from '@/core/specification'
import {
  HirElementProps,
  HirForProps,
  HirIfProps,
  HirMountProps,
  HirSymbolProps,
  HirTextProps,
} from './types'

const STRUCTURAL_BARRIER_KINDS = new Set(['hir.If', 'hir.For', 'hir.Mount', 'hir.Target'])

/** Проверяет, есть ли среди исходящих 'reads'-рёбер узла хотя бы один заражённый символ */
function hasTaintedDependency(node: GraphNode, graph: GraphView): boolean {
  for (const targetId of graph.getTargetsOf(node.id, 'reads')) {
    const sym = graph.get(targetId)

    if (sym?.kind === 'hir.Symbol' && (sym.props as HirSymbolProps).isTainted) {
      return true
    }
  }

  return false
}

export function createHirAnalysisStage(): { pass: RuleSet; spec: Specification } {
  // === 1. TAINT PROPAGATION (Сверху вниз от $define) ===

  // Правило 1.1: Распространение заражения между переменными (const b = a + 1)
  const PropagateSymbolTaint = new Rule<'hir.Symbol'>({
    name: 'PropagateSymbolTaint',
    description: 'Заражает переменную, если её инициализатор читает реактивную переменную',
    targetKind: 'hir.Symbol',
    inputInvariants: [],
    outputInvariants: [],
    when: (node, graph) => {
      const props = node.props as HirSymbolProps
      return !props.isTainted && hasTaintedDependency(node, graph)
    },
    apply: (node, ctx) => {
      ctx.patch<HirSymbolProps>(node.id, { isTainted: true })
    },
  })

  // Правило 1.2: Заражение атрибутов DOM-элемента (<div class={reactiveClass}>)
  const PropagateAttributeTaint = new Rule<'hir.Element'>({
    name: 'PropagateAttributeTaint',
    description: 'Помечает отдельные атрибуты элемента как реактивные, если они читают заражённые символы',
    targetKind: 'hir.Element',
    inputInvariants: [],
    outputInvariants: [],
    when: (node, graph) => {
      const { attributes } = node.props as HirElementProps
      return attributes.some(
        (attr) =>
          !attr.isTainted &&
          attr.deps.some((symId) => (graph.get(symId)?.props as HirSymbolProps | undefined)?.isTainted === true)
      )
    },
    apply: (node, ctx) => {
      const { attributes } = node.props as HirElementProps
      const nextAttributes = attributes.map((attr) => {
        if (attr.isTainted) return attr

        const tainted = attr.deps.some(
          (symId) => (ctx.get(symId)?.props as HirSymbolProps | undefined)?.isTainted === true
        )

        return tainted ? { ...attr, isTainted: true } : attr
      })

      ctx.patch<HirElementProps>(node.id, { attributes: nextAttributes })
    },
  })

  // Правило 1.3: Заражение текстовых узлов и директив (<if>, <for>, <mount>)
  const createReactiveNodeRule = <K extends 'hir.Text' | 'hir.If' | 'hir.For' | 'hir.Mount'>(kind: K) =>
    new Rule<K>({
      name: `PropagateTaint_${kind}`,
      description: `Помечает узел ${kind} как реактивный при наличии заражённых зависимостей`,
      targetKind: kind,
      inputInvariants: [],
      outputInvariants: [],
      when: (node, graph) => {
        const props = node.props as { isTainted: boolean }
        return !props.isTainted && hasTaintedDependency(node, graph)
      },
      apply: (node, ctx) => {
        ctx.patch<HirTextProps | HirIfProps | HirForProps | HirMountProps>(node.id, { isTainted: true })
      },
    })

  // === 2. STRUCTURAL DYNAMICS (Снизу вверх от <if>/<for>/<mount>/<target>) ===

  // Правило 2.1: Подъём флага структурной динамики от детей к родителю
  const PropagateStructuralDynamics = new Rule<'hir.Element'>({
    name: 'PropagateStructuralDynamics',
    description: 'Запрещает запекать элемент в статический <template>, если внутри есть <if>/<for>/<mount>/<target>',
    targetKind: 'hir.Element',
    inputInvariants: [],
    outputInvariants: [],
    when: (node, graph) => {
      const props = node.props as HirElementProps
      if (props.hasStructuralDynamics) return false

      for (const childId of graph.getChildrenOf(node.id)) {
        const child = graph.get(childId)
        if (!child) continue

        if (STRUCTURAL_BARRIER_KINDS.has(child.kind)) {
          return true
        }

        if (child.kind === 'hir.Element' && (child.props as HirElementProps).hasStructuralDynamics) {
          return true
        }
      }

      return false
    },
    apply: (node, ctx) => {
      ctx.patch<HirElementProps>(node.id, { hasStructuralDynamics: true })
    },
  })

  // === 3. СБОРКА ПРОХОДА И СПЕЦИФИКАЦИИ ===

  const pass = new RuleSet({
    name: 'HirAnalysisPass',
    strategy: 'fixpoint',
    maximumIterations: 500,
    rules: [
      PropagateSymbolTaint,
      PropagateAttributeTaint,
      createReactiveNodeRule('hir.Text'),
      createReactiveNodeRule('hir.If'),
      createReactiveNodeRule('hir.For'),
      createReactiveNodeRule('hir.Mount'),
      PropagateStructuralDynamics,
    ],
  })

  const spec = new Specification({
    name: 'AnalyzedHirSpec',
    level: 'HIR',
    graphInvariants: [],
    nodeInvariants: [
      new Invariant(
        'TaintFixpointReached',
        'Ни один незаражённый узел или атрибут не должен ссылаться на заражённый символ',
        (node, graph) => {
          if (node.kind === 'hir.Element') {
            const { attributes } = node.props as HirElementProps

            return !attributes.some(
              (attr) =>
                !attr.isTainted &&
                attr.deps.some((id) => (graph.get(id)?.props as HirSymbolProps | undefined)?.isTainted === true)
            )
          }

          if ('isTainted' in node.props && !(node.props as { isTainted: boolean }).isTainted) {
            return !hasTaintedDependency(node, graph)
          }

          return true
        }
      ),
      new Invariant<'hir.Element'>(
        'StructuralDynamicsConsistent',
        'Элемент обязан иметь hasStructuralDynamics=true, если среди его детей есть барьерные директивы',
        (node, graph) => {
          if (node.kind !== 'hir.Element') return true

          const props = node.props as HirElementProps
          if (props.hasStructuralDynamics) return true

          for (const childId of graph.getChildrenOf(node.id)) {
            const child = graph.get(childId)

            if (!child) continue
            if (STRUCTURAL_BARRIER_KINDS.has(child.kind)) return false
            if (child.kind === 'hir.Element' && (child.props as HirElementProps).hasStructuralDynamics) return false
          }

          return true
        }
      ),
    ],
  })

  return { pass, spec }
}
