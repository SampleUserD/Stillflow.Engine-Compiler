import { types } from '@babel/core'
import { GraphMutator, GraphNode, GraphNodeId, GraphView } from '@/core/graph'
import { Rule } from '@/core/rule'
import { RuleSet } from '@/core/rule-set'
import {
  ForFlags,
  IfFlags,
  LirExprProps,
  LirMountInstruction,
  LirMountOpProps,
  LirPatchInstruction,
  LirPatchOpProps,
  LirSubProgramProps,
  LirTemplateProps,
  LirUnmountInstruction,
  LirUnmountOpProps,
  RegId,
  SubProgramKind,
} from './types'
import {
  MirComponentCallProps,
  MirDynamicElementProps,
  MirForProps,
  MirIfProps,
  MirRawJsProps,
  MirScopeProps,
  MirSlotBindingProps,
  MirStaticTemplateProps,
} from '../03-mir/types'

export interface MirLoweringEnv {
  /** Печатает Babel AST выражения в JS-строку с переименованием символов (mangle) и возвращает список использованных SymbolNodeId */
  readonly compileExpression: (
    ast: types.Expression,
    scopeNodeId: GraphNodeId,
    graph: GraphView
  ) => { readonly code: string; readonly deps: readonly GraphNodeId[] }
}

export interface SubProgramContext {
  readonly spId: GraphNodeId
  readonly backend: string
  readonly needsBefore: boolean
  readonly parentReg: RegId | '$parent'
  readonly isExclusive: boolean
  readonly hasNextSibling: boolean
  readonly allocReg: () => RegId
  readonly emitMount: (inst: LirMountInstruction) => void
  readonly emitPatch: (mask: number, inst: LirPatchInstruction) => void
  readonly emitUnmount: (inst: LirUnmountInstruction) => void
  readonly compileExpr: (ast: types.Expression, sourceNodeId: GraphNodeId) => GraphNodeId
  readonly lowerChildScope: (
    scopeId: GraphNodeId,
    kind: SubProgramKind,
    ownParams: readonly GraphNodeId[],
    needsBefore: boolean,
    existingSpId?: GraphNodeId
  ) => GraphNodeId
}

export interface MirFeaturePlugin {
  readonly name: string
  readonly priority: number
  readonly lowerNode?: (node: GraphNode, ctx: SubProgramContext, graph: GraphMutator) => boolean
}

const hasExternalPatch = (spId: GraphNodeId, localParams: readonly GraphNodeId[], graph: GraphView): boolean => {
  const localSet = new Set(localParams)

  const checkNode = (id: GraphNodeId): boolean => {
    const n = graph.get(id)

    if (!n) return false

    if (n.kind === 'lir.GuardDirty') {
      return graph.getChildrenOf(id).some(checkNode)
    }

    if (n.kind === 'lir.PatchOp') {
      const inst = (n.props as LirPatchOpProps).instruction

      if ('exprId' in inst) {
        return graph.getTargetsOf(inst.exprId, 'reads').some((symId) => !localSet.has(symId))
      }
    }

    return false
  }

  return graph.getTargetsOf(spId, 'patch_op').some(checkNode)
}

// --- ПЛАГИН 1: dom-templates (priority: 20 — перехватывает StaticTemplate и SoA-циклы) ---
export const domTemplatesPlugin: MirFeaturePlugin = {
  name: 'dom-templates',
  priority: 20,

  lowerNode(node, ctx, graph) {
    // 1. Статический шаблон (<template>) + привязка внутренних слотов по domPath
    if (node.kind === 'mir.StaticTemplate') {
      const props = node.props as MirStaticTemplateProps & { siblingCounts?: Record<string, number> }
      const dst = ctx.allocReg()

      const templateNode = graph.add<string, LirTemplateProps>('LIR', 'lir.Template', {
        html: props.html,
        siblingCounts: props.siblingCounts ?? {},
      })

      const boundSlotIds = graph.getTargetsOf(node.id, 'binds_to')
      const regByPath = new Map<string, RegId>()
      const targets: Array<{ dst: RegId; path: readonly number[] }> = []

      const resolvePathReg = (domPath: readonly number[]): RegId => {
        if (domPath.length === 0) return dst

        const key = domPath.join('.')

        let r = regByPath.get(key)

        if (r === undefined) {
          r = ctx.allocReg()
          regByPath.set(key, r)
          targets.push({ dst: r, path: domPath })
        }

        return r
      }

      const deferredMounts: LirMountInstruction[] = []
      const deferredPatches: Array<{ mask: number; inst: LirPatchInstruction }> = []

      for (const slotId of boundSlotIds) {
        const slot = graph.get(slotId)?.props as MirSlotBindingProps | undefined
        if (!slot) continue

        const targetReg = resolvePathReg(slot.domPath)
        const exprId = ctx.compileExpr(slot.exprAst, slotId)

        if (slot.targetKind === 'text') {
          deferredMounts.push({ op: 'SET_TEXT', dst: targetReg, exprId })

          if (slot.dirtyMask !== 0) {
            deferredPatches.push({
              mask: slot.dirtyMask,
              inst: { op: 'PATCH_TEXT', target: targetReg, exprId },
            })
          }
        } else if (slot.targetKind === 'sf_event') {
          deferredMounts.push({
            op: 'SET_EXPR_ATTR',
            target: targetReg,
            targetKind: 'sf_event',
            name: slot.name!,
            exprId,
          })

          if (slot.dataExprAst) {
            const dataExprId = ctx.compileExpr(slot.dataExprAst, slotId)

            deferredMounts.push({
              op: 'SET_EXPR_ATTR',
              target: targetReg,
              targetKind: 'prop',
              name: `$$${slot.name!}_d`,
              exprId: dataExprId,
            })
          }
        } else {
          deferredMounts.push({
            op: 'SET_EXPR_ATTR',
            target: targetReg,
            targetKind: slot.targetKind,
            name: slot.name!,
            exprId,
          })

          if (slot.dirtyMask !== 0 && slot.targetKind !== 'event') {
            deferredPatches.push({
              mask: slot.dirtyMask,
              inst: {
                op: 'PATCH_ATTR',
                target: targetReg,
                targetKind: slot.targetKind,
                name: slot.name!,
                exprId,
              },
            })
          }
        }
      }

      ctx.emitMount({
        op: 'CLONE_TEMPLATE',
        dst,
        templateId: templateNode.id,
        parent: ctx.parentReg,
        append: ctx.parentReg !== '$parent' || !ctx.hasNextSibling,
        targets,
      })

      for (const m of deferredMounts) ctx.emitMount(m)
      for (const p of deferredPatches) ctx.emitPatch(p.mask, p.inst)

      return true
    }

    // 2. SoA-циклы (когда тело <for> — ровно 1 статический шаблон mir.StaticTemplate)
    if (node.kind === 'mir.For') {
      const forProps = node.props as MirForProps
      const itemScopeId = graph.getChildrenOf(node.id)[0]
      const itemChildren = graph.getChildrenOf(itemScopeId)
      const isSoa = itemChildren.length === 1 && graph.get(itemChildren[0])?.kind === 'mir.StaticTemplate'

      if (!isSoa) return false // Передаём управление плагину control-flow для обычного AoS-цикла

      const stateReg = ctx.allocReg()
      const ownParams = forProps.indexSymbolId
        ? [forProps.itemSymbolId, forProps.indexSymbolId]
        : [forProps.itemSymbolId]

      const itemSpId = ctx.lowerChildScope(itemScopeId, 'soa-driver', ownParams, false)
      const itemSp = graph.get(itemSpId)!

      let flags = ForFlags.IS_SOA
      if (ctx.isExclusive) flags |= ForFlags.IS_EXCLUSIVE
      if (graph.getTargetsOf(itemSpId, 'unmount_op').length > 0) flags |= ForFlags.HAS_UNMOUNT
      if (hasExternalPatch(itemSpId, ownParams, graph)) flags |= ForFlags.HAS_PATCH_ALL

      const collectionExprId = ctx.compileExpr(forProps.iterableAst, node.id)

      ctx.emitMount({
        op: 'MOUNT_FOR',
        stateReg,
        parent: ctx.parentReg,
        flags,
        collectionExprId,
        itemSpId,
      })

      ctx.emitPatch(forProps.dirtyMask, {
        op: 'PATCH_FOR',
        stateReg,
        parent: ctx.parentReg,
        flags,
        collectionExprId,
        itemSpId,
      })

      ctx.emitUnmount({ op: 'UNMOUNT_STATE', stateReg })
      void itemSp
      return true
    }

    return false
  },
}

// --- ПЛАГИН 2: dom-specifics (priority: 10 — структурно-динамические элементы и одиночный текст) ---
export const domSpecificsPlugin: MirFeaturePlugin = {
  name: 'dom-specifics',
  priority: 10,

  lowerNode(node, ctx, graph) {
    if (node.kind === 'mir.DynamicElement') {
      const props = node.props as MirDynamicElementProps
      const dst = ctx.allocReg()

      ctx.emitMount({
        op: 'CREATE_ELEMENT',
        dst,
        tag: props.tag,
        parent: ctx.parentReg,
        append: ctx.parentReg !== '$parent' || !ctx.hasNextSibling,
      })

      for (const slotId of graph.getTargetsOf(node.id, 'binds_to')) {
        const slot = graph.get(slotId)?.props as MirSlotBindingProps | undefined

        if (!slot) continue

        if (types.isBooleanLiteral(slot.exprAst) && slot.dirtyMask === 0 && slot.targetKind === 'attr') {
          ctx.emitMount({
            op: 'SET_STATIC_ATTR',
            target: dst,
            name: slot.name!,
            value: slot.exprAst.value,
          })

          continue
        }

        const exprId = ctx.compileExpr(slot.exprAst, slotId)

        ctx.emitMount({
          op: 'SET_EXPR_ATTR',
          target: dst,
          targetKind: slot.targetKind,
          name: slot.name!,
          exprId,
        })

        if (slot.dirtyMask !== 0 && slot.targetKind !== 'event') {
          ctx.emitPatch(slot.dirtyMask, {
            op: 'PATCH_ATTR',
            target: dst,
            targetKind: slot.targetKind,
            name: slot.name!,
            exprId,
          })
        }
      }

      // Дети mir.DynamicElement обрабатываются в контексте parentReg = dst
      // (вызывается из основного цикла обхода детей)
      return true
    }

    if (node.kind === 'mir.SlotBinding') {
      const slot = node.props as MirSlotBindingProps

      if (slot.targetKind !== 'text') return false

      const dst = ctx.allocReg()
      const exprId = ctx.compileExpr(slot.exprAst, node.id)

      ctx.emitMount({
        op: 'CREATE_TEXT',
        dst,
        exprId,
        parent: ctx.parentReg,
        append: ctx.parentReg !== '$parent' || !ctx.hasNextSibling,
      })

      if (slot.dirtyMask !== 0) {
        ctx.emitPatch(slot.dirtyMask, {
          op: 'PATCH_TEXT',
          target: dst,
          exprId,
        })
      }

      return true
    }

    return false
  },
}

// --- ПЛАГИН 3: control-flow (priority: 10 — <if>, AoS <for>, <mount>) ---
export const controlFlowPlugin: MirFeaturePlugin = {
  name: 'control-flow',
  priority: 10,

  lowerNode(node, ctx, graph) {

    if (node.kind === 'mir.ComponentCall') {
      const props = node.props as MirComponentCallProps
      const calleeSymId = graph.getTargetsOf(node.id, 'binds_to')[0]

      if (calleeSymId === undefined) return false

      const calleeSpId = graph.getTargetsOf(calleeSymId, 'binds_to')[0]

      if (calleeSpId === undefined) {
        throw new Error(`[LowerMirToLir] Recursive component #${calleeSymId} has no lowered SubProgram`)
      }

      const stateReg = ctx.allocReg()
      const argExprIds = props.argsAst.map((ast) => ctx.compileExpr(ast, node.id))
      const totalMask = props.argMasks.reduce((acc, m) => acc | m, 0)

      ctx.emitMount({
        op: 'MOUNT_CALL',
        stateReg,
        parent: ctx.parentReg,
        calleeSpId,
        argExprIds,
        hasNextSibling: ctx.hasNextSibling,
      })

      if (totalMask !== 0) {
        ctx.emitPatch(totalMask, {
          op: 'PATCH_CALL',
          stateReg,
          argExprIds,
        })
      }

      ctx.emitUnmount({ op: 'UNMOUNT_STATE', stateReg })

      return true
    }

    if (node.kind === 'mir.If') {
      const props = node.props as MirIfProps
      const stateReg = ctx.allocReg()
      const branchScopeIds = graph.getTargetsOf(node.id, 'branch')

      let flags = IfFlags.NONE

      if (ctx.isExclusive) flags |= IfFlags.IS_EXCLUSIVE

      const branches: Array<{ condExprId: GraphNodeId | null; spId: GraphNodeId }> = []

      let anyBranchHasPatch = false

      branchScopeIds.forEach((bScopeId, idx) => {
        const spId = ctx.lowerChildScope(bScopeId, 'branch', [], !ctx.isExclusive)
        if (graph.getTargetsOf(spId, 'unmount_op').length > 0) flags |= IfFlags.HAS_UNMOUNT
        if (graph.getTargetsOf(spId, 'patch_op').length > 0) anyBranchHasPatch = true

        const condAst = idx < props.conditionsAst.length ? props.conditionsAst[idx] : null
        const condExprId = condAst ? ctx.compileExpr(condAst, node.id) : null
        branches.push({ condExprId, spId })
      })

      const totalMask = props.conditionMasks.reduce((acc, m) => acc | m, 0)

      ctx.emitMount({
        op: 'MOUNT_IF',
        stateReg,
        parent: ctx.parentReg,
        flags,
        branches,
      })

      if (totalMask !== 0 || anyBranchHasPatch) {
        ctx.emitPatch(totalMask, {
          op: 'PATCH_IF',
          stateReg,
          parent: ctx.parentReg,
          flags,
          branches,
        })
      }

      ctx.emitUnmount({ op: 'UNMOUNT_STATE', stateReg })

      return true
    }

    if (node.kind === 'mir.For') {
      const props = node.props as MirForProps
      const stateReg = ctx.allocReg()
      const itemScopeId = graph.getChildrenOf(node.id)[0]
      const ownParams = props.indexSymbolId
        ? [props.itemSymbolId, props.indexSymbolId]
        : [props.itemSymbolId]
      // AoS-элементы всегда используют маркер вставки (needsBefore = true)
      const itemSpId = ctx.lowerChildScope(itemScopeId, 'loop-item', ownParams, true)

      let flags = ForFlags.NONE

      if (ctx.isExclusive) flags |= ForFlags.IS_EXCLUSIVE
      if (graph.getTargetsOf(itemSpId, 'unmount_op').length > 0) flags |= ForFlags.HAS_UNMOUNT
      if (hasExternalPatch(itemSpId, ownParams, graph)) flags |= ForFlags.HAS_PATCH_ALL

      const collectionExprId = ctx.compileExpr(props.iterableAst, node.id)

      ctx.emitMount({
        op: 'MOUNT_FOR',
        stateReg,
        parent: ctx.parentReg,
        flags,
        collectionExprId,
        itemSpId,
      })

      ctx.emitPatch(props.dirtyMask, {
        op: 'PATCH_FOR',
        stateReg,
        parent: ctx.parentReg,
        flags,
        collectionExprId,
        itemSpId,
      })

      ctx.emitUnmount({ op: 'UNMOUNT_STATE', stateReg })
      return true
    }

    if (node.kind === 'mir.SlotBinding') {
      const slot = node.props as MirSlotBindingProps

      if (slot.targetKind !== 'mount') return false

      const stateReg = ctx.allocReg()
      const exprId = ctx.compileExpr(slot.exprAst, node.id)

      ctx.emitMount({
        op: 'MOUNT_DYNAMIC',
        stateReg,
        parent: ctx.parentReg,
        exprId,
        isExclusive: !ctx.hasNextSibling,
      })

      if (slot.dirtyMask !== 0) {
        ctx.emitPatch(slot.dirtyMask, {
          op: 'PATCH_DYNAMIC',
          stateReg,
          exprId,
          isExclusive: !ctx.hasNextSibling,
        })
      }

      ctx.emitUnmount({ op: 'UNMOUNT_STATE', stateReg })

      return true
    }

    return false
  },
}
// --- СБОРКА ПРОХОДА LowerMirToLirPass ---
export function createMirToLirPass(
  targetsByBackend: ReadonlyMap<string, readonly MirFeaturePlugin[]>,
  defaultPlugins: readonly MirFeaturePlugin[],
  env: MirLoweringEnv
): RuleSet {
  const lowerScope = (
    scopeId: GraphNodeId,
    kind: SubProgramKind,
    ownParams: readonly GraphNodeId[],
    needsBefore: boolean,
    graph: GraphMutator,
    existingSpId?: GraphNodeId,
    parentCaptured: readonly GraphNodeId[] = []
  ): GraphNodeId => {
    const scopeProps = graph.get(scopeId)!.props as MirScopeProps
    const backend = scopeProps.backend
    const rawPlugins = targetsByBackend.get(backend) ?? defaultPlugins
    const plugins = [...rawPlugins].sort((a, b) => b.priority - a.priority)

    let nextReg = 0

    const allocReg = (): RegId => nextReg++ as RegId
    const spNode =
      existingSpId !== undefined
        ? graph.get(existingSpId)!
        : graph.add<string, LirSubProgramProps>('LIR', 'lir.SubProgram', {
          kind,
          backend,
          needsBefore,
          registerCount: 0,
          contextSymbolId: scopeProps.contextSymbolId,
          ownParams,
          capturedParams: parentCaptured,
        })

    const emitMount = (instruction: LirMountInstruction): void => {
      const opNode = graph.add<string, LirMountOpProps>('LIR', 'lir.MountOp', { instruction })
      graph.link(spNode.id, opNode.id, 'mount_op')
    }

    const emitPatch = (mask: number, instruction: LirPatchInstruction): void => {
      const opNode = graph.add<string, LirPatchOpProps>('LIR', 'lir.PatchOp', { mask, instruction })
      graph.link(spNode.id, opNode.id, 'patch_op')
    }

    const emitUnmount = (instruction: LirUnmountInstruction): void => {
      const opNode = graph.add<string, LirUnmountOpProps>('LIR', 'lir.UnmountOp', { instruction })
      graph.link(spNode.id, opNode.id, 'unmount_op')
    }

    const compileExpr = (ast: types.Expression, sourceNodeId: GraphNodeId): GraphNodeId => {
      const { code, deps } = env.compileExpression(ast, sourceNodeId, graph)
      const exprNode = graph.add<string, LirExprProps>('LIR', 'lir.Expr', { code })

      for (const depSymId of deps) {
        graph.link(exprNode.id, depSymId, 'reads')
      }

      return exprNode.id
    }

    const lowerChildren = (rawNodeIds: readonly GraphNodeId[], parentReg: RegId | '$parent'): void => {
      const nodeIds = rawNodeIds.filter(id => graph.get(id)?.kind !== 'hir.Symbol')
      const isExclusive = parentReg !== '$parent' && nodeIds.length === 1

      for (let i = 0; i < nodeIds.length; i++) {
        const childId = nodeIds[i]
        const childNode = graph.get(childId)

        if (!childNode || childNode.kind === 'hir.Symbol') continue

        let capturedDstReg: RegId | undefined

        const hasNextSibling = i < nodeIds.length - 1
        const ctx: SubProgramContext = {
          spId: spNode.id,
          backend,
          needsBefore,
          parentReg,
          isExclusive,
          hasNextSibling,
          allocReg: () => {
            const r = allocReg()
            if (capturedDstReg === undefined) capturedDstReg = r
            return r
          },
          emitMount,
          emitPatch,
          emitUnmount,
          compileExpr,
          lowerChildScope: (subScopeId, subKind, subParams, subNeedsBefore) => {
            const spProps = spNode.props as LirSubProgramProps
            const inherited = [...spProps.ownParams, ...spProps.capturedParams]

            return lowerScope(subScopeId, subKind, subParams, subNeedsBefore, graph, undefined, inherited)
          },
        }

        let handled = false

        for (const plugin of plugins) {
          if (plugin.lowerNode?.(childNode, ctx, graph)) {
            handled = true
            break
          }
        }

        if (!handled) {
          throw new Error(`[LowerMirToLir] No plugin handled "${childNode.kind}" in backend "${backend}"`)
        }

        // Если это был mir.DynamicElement, рекурсивно понижаем его детей внутрь созданного регистра
        if (childNode.kind === 'mir.DynamicElement' && capturedDstReg !== undefined) {
          lowerChildren(graph.getChildrenOf(childId), capturedDstReg)
        }
      }
    }

    lowerChildren(graph.getChildrenOf(scopeId), '$parent')
    // Фиксируем итоговое количество выделенных регистров в lir.SubProgram

    graph.patch(spNode.id, { registerCount: nextReg })

    return spNode.id
  }

  const LowerRawJsToLirRule = new Rule<'mir.RawJs'>({
    name: 'LowerMirRawJs',
    description: 'Переносит mir.RawJs в lir.RawJs для эмита на верхний уровень модуля',
    targetKind: 'mir.RawJs',
    inputInvariants: [],
    outputInvariants: [],
    when: () => true,
    apply: (node, ctx) => {
      const { code } = node.props as MirRawJsProps
      const lirRaw = ctx.add('LIR', 'lir.RawJs', { code })
      ctx.replace(node.id, lirRaw.id)
    },
  })

  const LowerImportToLirRule = new Rule<'mir.Import'>({
    name: 'LowerMirImport',
    description: 'Переносит mir.Import в lir.Import для эмита в заголовок модуля',
    targetKind: 'mir.Import',
    inputInvariants: [],
    outputInvariants: [],
    when: () => true,
    apply: (node, ctx) => {
      const lirImp = ctx.add('LIR', 'lir.Import', { ...(node.props as Record<string, unknown>) })

      ctx.replace(node.id, lirImp.id)
    },
  })

  const LowerRecursiveComponentScopeRule = new Rule<'mir.Scope'>({
    name: 'LowerRecursiveComponentScope',
    description: 'Понижает скоупы рекурсивных компонентов в отдельные LIR-подпрограммы',
    targetKind: 'mir.Scope',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => (node.props as MirScopeProps).scopeKind === 'component',
    apply: (node, ctx) => {
      const props = node.props as MirScopeProps & { params?: readonly GraphNodeId[] }
      const ownerSym = Array.from(ctx.getNodesByKind('hir.Symbol')).find((sym) => (sym.props as { bodyScopeId?: GraphNodeId }).bodyScopeId === node.id)

      if (!ownerSym) return

      // Резервируем SubProgram заранее и привязываем к символу, чтобы рекурсивный вызов внутри тела видел свой calleeSpId
      const reservedSp = ctx.add<string, LirSubProgramProps>('LIR', 'lir.SubProgram', {
        kind: 'component',
        backend: props.backend,
        needsBefore: true,
        registerCount: 0,
        contextSymbolId: props.contextSymbolId,
        ownParams: props.params ?? [],
        capturedParams: [],
      })

      ctx.link(ownerSym.id, reservedSp.id, 'binds_to')

      lowerScope(node.id, 'component', props.params ?? [], true, ctx, reservedSp.id)
    },
  })

  const LowerRootMirScopeRule = new Rule<'mir.Scope'>({
    name: 'LowerMirToLir',
    description: 'Понижает корневые MIR-скоупы и их поддеревья в LIR-подпрограммы через плагины таргетов',
    targetKind: 'mir.Scope',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => {
      const kind = (node.props as MirScopeProps).scopeKind
      return kind === 'global' || kind === 'local'
    },
    apply: (node, ctx) => {
      const props = node.props as MirScopeProps
      const kind: SubProgramKind = props.scopeKind === 'global' ? 'root' : 'dynamic'
      const spId = lowerScope(node.id, kind, [], kind === 'dynamic', ctx)

      ctx.replace(node.id, spId)
    },
  })

  const CleanupRemainingMirRule = new Rule<'lir.SubProgram'>({
    name: 'CleanupLoweredMirNodes',
    description: 'Удаляет оставшиеся в графе узлы уровня MIR после завершения понижения в LIR',
    targetKind: 'lir.SubProgram',
    inputInvariants: [],
    outputInvariants: [],
    when: (_, view) => {
      for (const _ of view.getNodesByLevel('MIR')) {
        return true
      }

      return false
    },
    apply: (_, ctx) => {
      for (const mirNode of Array.from(ctx.getNodesByLevel('MIR'))) {
        ctx.remove(mirNode.id)
      }
    },
  })

  return new RuleSet({
    name: 'LowerMirToLirPass',
    strategy: 'once',
    maximumIterations: 1,
    rules: [LowerImportToLirRule, LowerRawJsToLirRule, LowerRecursiveComponentScopeRule, LowerRootMirScopeRule, CleanupRemainingMirRule],
  })
}