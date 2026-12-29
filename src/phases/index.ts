import { generate, types } from '@babel/core'
import { GraphNodeId, GraphView } from '@/core/graph'
import { GraphStore } from '@/core/graph-store'
import { Invariant } from '@/core/invariant'
import { CompilerPipeline } from '@/core/pipeline'
import { Rule } from '@/core/rule'
import { RuleSet } from '@/core/rule-set'
import { Specification } from '@/core/specification'

import { createModuleResolutionStage, ModuleResolverEnv } from '@/phases/01-module-graph'
import { HirModuleProps } from '@/phases/01-module-graph/types'
import { createHirAnalysisStage } from '@/phases/02-hir/hir-analysis-pass'
import { createBuildHirStage } from '@/phases/02-hir/hir-build-pass'
import { createInlineComponentRule, InlineContext } from '@/phases/02-hir/hir-inline-pass'
import { ReactivePathTrie } from '@/phases/02-hir/reactive-path-trie'
import { HirScopeProps, HirSymbolProps } from '@/phases/02-hir/types'
import { createHirToMirStage, LoweringContext } from '@/phases/03-mir'
import {
  controlFlowPlugin,
  createMirToLirPass,
  domSpecificsPlugin,
  domTemplatesPlugin,
  MirFeaturePlugin,
  MirLoweringEnv,
} from '@/phases/04-lir/plugins'
import { LirSubProgramProps } from '@/phases/04-lir/types'
import { generateModuleCodeFromGraph } from '@/phases/05-codegen'
import {
  CodegenPlugin,
  GeneratedModuleOutput,
  TargetCodegenDefinition,
} from '@/phases/05-codegen/emit-soa'
import { stripTypeScriptFromAst } from '@/phases/strip-ts'

export interface TargetDefinition {
  readonly targetId: string
  readonly runtimePkg?: string
  readonly helpersPkg?: string
  readonly mirPlugins: readonly MirFeaturePlugin[]
  readonly codegenPlugins: readonly CodegenPlugin[]
}

export interface CompileOptions {
  readonly entryPath: string
  readonly env: ModuleResolverEnv
  readonly uid?: number
  readonly defaultTarget: TargetDefinition
  readonly targets?: ReadonlyMap<string, TargetDefinition>
}

export interface CompileResult extends GeneratedModuleOutput {
  readonly graph: GraphStore
}

/** Встроенный набор стандартных MIR-плагинов для DOM-таргета */
export const DEFAULT_DOM_MIR_PLUGINS: readonly MirFeaturePlugin[] = [
  domTemplatesPlugin,
  domSpecificsPlugin,
  controlFlowPlugin,
]

/** Проверяет достижимость `targetCompId` из тела `currentCompId` по вызовам компонентов (DFS по HIR-графу) */
function canReachComponent(
  currentCompId: GraphNodeId,
  targetCompId: GraphNodeId,
  graph: GraphView,
  visited = new Set<GraphNodeId>()
): boolean {
  if (visited.has(currentCompId)) return false
  visited.add(currentCompId)

  const sym = graph.get(currentCompId)
  const bodyScopeId = (sym?.props as { bodyScopeId?: GraphNodeId } | undefined)?.bodyScopeId
  if (bodyScopeId === undefined) return false

  const walkSubtree = (nodeId: GraphNodeId): boolean => {
    const node = graph.get(nodeId)
    if (!node) return false

    if (node.kind === 'hir.ComponentCall') {
      const calleeId = graph.getTargetsOf(node.id, 'binds_to')[0]
      if (calleeId === targetCompId) return true
      if (calleeId !== undefined && canReachComponent(calleeId, targetCompId, graph, visited)) {
        return true
      }
    }

    for (const childId of graph.getChildrenOf(nodeId)) {
      if (walkSubtree(childId)) return true
    }

    for (const branchId of graph.getTargetsOf(nodeId, 'branch')) {
      if (walkSubtree(branchId)) return true
    }

    return false
  }

  return walkSubtree(bodyScopeId)
}

/** Резолвер имени символа вверх по иерархии графа для конкретного узла */
function resolveSymbolInNodeContext(
  graph: GraphView,
  startNodeId: GraphNodeId,
  name: string
): GraphNodeId | undefined {
  const stepUp = (id: GraphNodeId): GraphNodeId | undefined => graph.getParentOf(id) ?? graph.getSourcesOf(id, 'binds_to')[0]

  for (const depId of graph.getTargetsOf(startNodeId, 'reads')) {
    const dep = graph.get(depId)

    if (dep?.kind === 'hir.Symbol' && (dep.props as HirSymbolProps).name === name) {
      return dep.id
    }
  }

  let cur: GraphNodeId | undefined = startNodeId

  while (cur !== undefined) {
    const node = graph.get(cur)

    if (!node) {
      break
    }

    for (const childId of graph.getChildrenOf(cur)) {
      const child = graph.get(childId)

      if (child?.kind === 'hir.Symbol' && (child.props as HirSymbolProps).name === name) {
        return child.id
      }
    }

    if (node.kind === 'hir.Scope') {
      const p = node.props as { params?: readonly GraphNodeId[] }

      if (p.params) {
        for (const paramId of p.params) {
          const paramSym = graph.get(paramId)

          if (paramSym && (paramSym.props as HirSymbolProps).name === name) {
            return paramSym.id
          }
        }
      }
    }

    if (node.kind === 'hir.For' || node.kind === 'mir.For') {
      const props = node.props as { itemSymbolId?: GraphNodeId; indexSymbolId?: GraphNodeId }

      if (props.itemSymbolId !== undefined) {
        const itemSym = graph.get(props.itemSymbolId)

        if (itemSym && (itemSym.props as HirSymbolProps).name === name) return itemSym.id
      }

      if (props.indexSymbolId !== undefined) {
        const idxSym = graph.get(props.indexSymbolId)
        if (idxSym && (idxSym.props as HirSymbolProps).name === name) return idxSym.id
      }
    }

    cur = stepUp(cur)
  }

  for (const sym of graph.getNodesByKind('hir.Symbol')) {
    if ((sym.props as HirSymbolProps).name === name) {
      return sym.id
    }
  }

  return undefined
}

/**
 * Компилирует проект, начиная с `entryPath`, через 5 графовых фаз:
 * 01-module-graph -> 02-hir -> 03-mir -> 04-lir -> 05-codegen
 */
export async function compileProject(options: CompileOptions): Promise<CompileResult> {
  const { entryPath, env, uid = 0, defaultTarget, targets } = options
  const graph = new GraphStore()

  // Регистрируем входной модуль в графе

  graph.add<string, HirModuleProps>('HIR', 'hir.Module', {
    path: entryPath,
    isEntry: true,
    status: 'pending',
  })

  // Таблица префиксных деревьев масок ($root / $self -> ReactivePathTrie)
  const pathTries = new Map<GraphNodeId, ReactivePathTrie>()
  const registeredVars = new Set<GraphNodeId>()
  const inlineCtx: InlineContext = { pathTries }

  // Детерминированное переименование символов при печати JS-выражений
  const mangledNames = new Map<GraphNodeId, string>()
  let mangleCounter = 0

  const mangleSymbol = (symId: GraphNodeId): string => {
    const existing = mangledNames.get(symId)
    if (existing !== undefined) return existing

    const symNode = graph.get(symId)
    const props = symNode?.props as HirSymbolProps | undefined
    if (!props) return `_sym_${symId}`

    if (props.kind === 'external' || props.kind === 'root_ctx') {
      mangledNames.set(symId, props.name)
      return props.name
    }

    const mangled = `${props.name}_${mangleCounter++}`
    mangledNames.set(symId, mangled)
    return mangled
  }

  // --- ФАЗА 1: Разрешение графа модулей и импортов ---
  const moduleStage = createModuleResolutionStage(env)

  // --- ФАЗА 2.1: Построение HIR из AST ---
  const buildHirStage = createBuildHirStage()

  // --- ФАЗА 2.2: Детект рекурсивных компонентов по графу вызовов ---
  const detectRecursionRule = new Rule<'hir.Symbol'>({
    name: 'DetectRecursiveComponents',
    description: 'Помечает компоненты, имеющие прямую или косвенную рекурсию в графе вызовов',
    targetKind: 'hir.Symbol',
    inputInvariants: [],
    outputInvariants: [],
    when: (node, view) => {
      const props = node.props as HirSymbolProps & { isComponent?: boolean; isRecursive?: boolean }
      if (!props.isComponent || props.isRecursive) return false
      return canReachComponent(node.id, node.id, view)
    },
    apply: (node, ctx) => {
      ctx.patch(node.id, { isRecursive: true })
    },
  })

  const detectRecursionPass = new RuleSet({
    name: 'DetectRecursiveComponentsPass',
    strategy: 'once',
    maximumIterations: 1,
    rules: [detectRecursionRule],
  })

  // --- ФАЗА 2.3: Инлайнинг нерекурсивных компонентов ---
  const inlinePass = new RuleSet({
    name: 'HirInlinePass',
    strategy: 'fixpoint',
    maximumIterations: 200,
    rules: [createInlineComponentRule(inlineCtx)],
  })

  const cleanupComponentScopesRule = new Rule<'hir.Scope'>({
    name: 'CleanupComponentScopes',
    description: 'Удаляет шаблонные hir.Scope компонентов после завершения инлайнинга',
    targetKind: 'hir.Scope',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => (node.props as HirScopeProps).scopeKind === 'component',
    apply: (node, ctx) => {
      // Находим символ компонента, которому принадлежит этот bodyScopeId
      const ownerComp = Array.from(ctx.getNodesByKind('hir.Symbol')).find((sym) => (sym.props as { bodyScopeId?: GraphNodeId }).bodyScopeId === node.id)
      const isRecursive = Boolean((ownerComp?.props as { isRecursive?: boolean } | undefined)?.isRecursive)

      if (isRecursive) {
        // Для рекурсивного компонента привязываем contextSymbolId ($root), чтобы он мог скомпилироваться в отдельную SubProgram
        const rootCtx = Array.from(ctx.getNodesByKind('hir.Symbol')).find((sym) => (sym.props as HirSymbolProps).kind === 'root_ctx')

        if (rootCtx && (node.props as { contextSymbolId?: GraphNodeId }).contextSymbolId === undefined) {
          ctx.patch(node.id, { contextSymbolId: rootCtx.id })
        }

        return
      }

      const removeSubtree = (id: GraphNodeId): void => {
        for (const childId of [...ctx.getChildrenOf(id)]) {
          removeSubtree(childId)
        }

        for (const branchId of [...ctx.getTargetsOf(id, 'branch')]) {
          removeSubtree(branchId)
        }

        ctx.remove(id)
      }

      removeSubtree(node.id)
    },
  })

  const cleanupComponentScopesPass = new RuleSet({
    name: 'CleanupComponentScopesPass',
    strategy: 'once',
    maximumIterations: 1,
    rules: [cleanupComponentScopesRule],
  })

  const inlineSpec = new Specification({
    name: 'InlinedHirSpec',
    level: 'HIR',
    graphInvariants: [],
    nodeInvariants: [
      new Invariant(
        'NoNonRecursiveCallsRemain',
        'Все нерекурсивные вызовы компонентов должны быть заинлайнены',
        (node, view) => {
          if (node.kind !== 'hir.ComponentCall') return true
          const calleeId = view.getTargetsOf(node.id, 'binds_to')[0]
          const callee = calleeId !== undefined ? view.get(calleeId) : undefined
          return Boolean((callee?.props as { isRecursive?: boolean } | undefined)?.isRecursive)
        }
      ),
    ],
  })

  // --- ФАЗА 2.4: Taint-анализ, структурная динамика и регистрация масок в ReactivePathTrie ---
  const analysisStage = createHirAnalysisStage()

  const registerScopeTriesRule = new Rule<'hir.Scope'>({
    name: 'RegisterScopePathTries',
    description: 'Инициализирует ReactivePathTrie для каждого реактивного скоупа ($root / $self)',
    targetKind: 'hir.Scope',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => {
      const ctxId = (node.props as HirScopeProps & { contextSymbolId?: GraphNodeId }).contextSymbolId
      return ctxId !== undefined && !pathTries.has(ctxId)
    },
    apply: (node) => {
      const ctxId = (node.props as HirScopeProps & { contextSymbolId: GraphNodeId }).contextSymbolId
      pathTries.set(ctxId, new ReactivePathTrie())
    },
  })

  const registerReactiveVarsInTrieRule = new Rule<'hir.Symbol'>({
    name: 'RegisterReactiveVarsInTrie',
    description: 'Выделяет биты в ReactivePathTrie для реактивных переменных ($define)',
    targetKind: 'hir.Symbol',
    inputInvariants: [],
    outputInvariants: [],
    when: (node, view) => {
      const props = node.props as HirSymbolProps

      if (props.kind !== 'reactive_var' || registeredVars.has(node.id)) return false

      const ctxId = view.getTargetsOf(node.id, 'binds_to')[0]

      return ctxId !== undefined && pathTries.has(ctxId)
    },
    apply: (node, ctx) => {
      const ctxId = ctx.getTargetsOf(node.id, 'binds_to')[0]
      const trie = pathTries.get(ctxId)!
      trie.allocateMutationBit([node.id])
      registeredVars.add(node.id)
    },
  })

  const fullHirAnalysisPass = new RuleSet({
    name: analysisStage.pass.description.name,
    strategy: 'fixpoint',
    maximumIterations: 500,
    rules: [
      registerScopeTriesRule,
      registerReactiveVarsInTrieRule,
      ...analysisStage.pass.description.rules,
    ],
  })

  const fullHirAnalysisSpec = new Specification({
    name: analysisStage.spec.description.name,
    level: 'HIR',
    graphInvariants: analysisStage.spec.description.graphInvariants,
    nodeInvariants: [
      ...analysisStage.spec.description.nodeInvariants,
      new Invariant(
        'AllReactiveVarsRegisteredInTrie',
        'Каждая реактивная переменная ($define) должна быть зарегистрирована в ReactivePathTrie своего контекста',
        (node, view) => {
          if (node.kind !== 'hir.Symbol') return true
          if ((node.props as HirSymbolProps).kind !== 'reactive_var') return true
          const ctxId = view.getTargetsOf(node.id, 'binds_to')[0]
          return ctxId !== undefined && pathTries.has(ctxId) && registeredVars.has(node.id)
        }
      ),
    ],
  })

  // --- ФАЗА 3: Понижение HIR -> MIR ---
  const loweringCtx: LoweringContext = {
    pathTries,
    resolveSymbolInNode: (nodeId, name) => resolveSymbolInNodeContext(graph, nodeId, name),
    compileStatement(ast, nodeId) {
      const cloned = types.cloneNode(ast, true)
      const localParams = new Set<string>()

      if (types.isFunctionDeclaration(cloned)) {
        for (const p of cloned.params) {
          if (types.isIdentifier(p)) localParams.add(p.name)
        }
      }

      const visit = (cur: types.Node): void => {
        if (types.isIdentifier(cur)) {
          if (localParams.has(cur.name) || cur.name === 'undefined' || cur.name === '$root' || cur.name === '$self') {
            return
          }

          const symId = resolveSymbolInNodeContext(graph, nodeId, cur.name)

          if (symId !== undefined) {
            cur.name = mangleSymbol(symId)
          }

          return
        }

        if ((types.isMemberExpression(cur) || types.isOptionalMemberExpression(cur)) && !cur.computed) {
          visit(cur.object)
          return
        }

        if (types.isObjectProperty(cur) && !cur.computed) {
          visit(cur.value)
          return
        }

        for (const key of types.VISITOR_KEYS[cur.type] ?? []) {
          const val = (cur as unknown as Record<string, unknown>)[key]

          if (Array.isArray(val)) {
            for (const item of val) {
              if (types.isNode(item)) visit(item)
            }
          } else if (types.isNode(val)) {
            visit(val)
          }
        }
      }

      visit(cloned)

      const cleanAst = stripTypeScriptFromAst(cloned)

      return generate(cleanAst, { compact: false }).code
    }
  }
  const hirToMirStage = createHirToMirStage(loweringCtx)

  // --- ФАЗА 4: Понижение MIR -> LIR через плагины таргетов ---
  const mirPluginsByBackend = new Map<string, readonly MirFeaturePlugin[]>()

  if (targets) {
    for (const [backend, def] of targets) {
      mirPluginsByBackend.set(backend, def.mirPlugins)
    }
  }

  const mirLoweringEnv: MirLoweringEnv = {
    compileExpression(ast, scopeNodeId, view) {
      const clonedAst = types.cloneNode(ast, true)
      const usedDeps = new Set<GraphNodeId>()

      const rewriteIdentifiers = (cur: types.Node): types.Node | void => {
        if (types.isIdentifier(cur)) {
          if (cur.name === 'undefined' || cur.name === '$root' || cur.name === '$self') return

          const symId = resolveSymbolInNodeContext(view, scopeNodeId, cur.name)

          if (symId !== undefined) {
            const symProps = view.get(symId)?.props as HirSymbolProps | undefined

            if (symProps?.kind === 'binding' && symProps.initAst) {
              const inlinedExpr = types.cloneNode(symProps.initAst, true)
              const nested = rewriteIdentifiers(inlinedExpr)
              return nested ?? inlinedExpr
            }

            usedDeps.add(symId)
            cur.name = mangleSymbol(symId)
          }

          return
        }

        if ((types.isMemberExpression(cur) || types.isOptionalMemberExpression(cur)) && !cur.computed) {
          const nextObj = rewriteIdentifiers(cur.object)
          if (nextObj && types.isExpression(nextObj)) cur.object = nextObj
          return
        }

        if (types.isObjectProperty(cur) && !cur.computed) {
          const nextVal = rewriteIdentifiers(cur.value)
          if (nextVal && types.isExpression(nextVal)) cur.value = nextVal
          return
        }

        for (const key of types.VISITOR_KEYS[cur.type] ?? []) {
          const val = (cur as unknown as Record<string, unknown>)[key]
          if (Array.isArray(val)) {
            for (let idx = 0; idx < val.length; idx++) {
              const item = val[idx]
              if (types.isNode(item)) {
                const replaced = rewriteIdentifiers(item)
                if (replaced) val[idx] = replaced
              }
            }
          } else if (types.isNode(val)) {
            const replaced = rewriteIdentifiers(val)
            if (replaced) (cur as unknown as Record<string, unknown>)[key] = replaced
          }
        }
      }

      const replacedRoot = rewriteIdentifiers(clonedAst)
      const finalAst = replacedRoot && types.isExpression(replacedRoot) ? replacedRoot : clonedAst
      const cleanAst = stripTypeScriptFromAst(finalAst)

      return {
        code: generate(cleanAst, { compact: true }).code,
        deps: Array.from(usedDeps),
      }
    },
  }

  const mirToLirPass = createMirToLirPass(mirPluginsByBackend, defaultTarget.mirPlugins, mirLoweringEnv)

  const insertGuardDirtyRule = new Rule<'lir.SubProgram'>({
    name: 'InsertGuardDirty',
    description: 'Оборачивает lir.PatchOp с ненулевой маской в узлы lir.GuardDirty',
    targetKind: 'lir.SubProgram',
    inputInvariants: [],
    outputInvariants: [],
    when: (node, view) => {
      const patchTargets = view.getTargetsOf(node.id, 'patch_op')

      return patchTargets.some((id) => view.get(id)?.kind === 'lir.PatchOp')
    },
    apply: (node, ctx) => {
      const patchOpIds = [...ctx.getTargetsOf(node.id, 'patch_op')].filter((id) => ctx.get(id)?.kind === 'lir.PatchOp')

      const byMask = new Map<number, GraphNodeId[]>()

      for (const opId of patchOpIds) {
        const mask = (ctx.get(opId)!.props as { mask: number }).mask

        ctx.unlink(node.id, opId, 'patch_op')

        const list = byMask.get(mask) ?? []

        list.push(opId)
        byMask.set(mask, list)
      }

      for (const [mask, ops] of byMask) {
        const guardNode = ctx.add('LIR', 'lir.GuardDirty', { mask })

        ctx.link(node.id, guardNode.id, 'patch_op')

        for (const opId of ops) {
          ctx.appendNode(guardNode.id, opId)
        }
      }
    },
  })

  const lirOptPass = new RuleSet({
    name: 'LirOptimizePass',
    strategy: 'once',
    maximumIterations: 1,
    rules: [insertGuardDirtyRule],
  })

  const lirSpec = new Specification({
    name: 'PureLirSpec',
    level: 'LIR',
    graphInvariants: [
      (view) => {
        const remainingMir = Array.from(view.getNodesByLevel('MIR'))
        return remainingMir.length > 0
          ? `Unlowered MIR nodes (${remainingMir.length}) remained after LowerMirToLirPass`
          : null
      },
    ],
    nodeInvariants: [
      new Invariant<'lir.SubProgram'>(
        'ValidSubProgramRegisters',
        'Число регистров подпрограммы должно быть >= 0',
        (node) => {
          if (node.kind !== 'lir.SubProgram') return true
          return (node.props as LirSubProgramProps).registerCount >= 0
        }
      ),
    ],
  })

  // --- ЕДИНЫЙ ПАЙПЛАЙН КОМПИЛЯЦИИ ---
  const pipeline = new CompilerPipeline()
    .pipe(moduleStage.pass, moduleStage.spec)
    .pipe(buildHirStage.pass, buildHirStage.spec)
    .pipe(detectRecursionPass)
    .pipe(inlinePass, inlineSpec)
    .pipe(cleanupComponentScopesPass)
    .pipe(fullHirAnalysisPass, fullHirAnalysisSpec)
    .pipe(hirToMirStage.pass, hirToMirStage.spec)
    .pipe(mirToLirPass, lirSpec)
    .pipe(lirOptPass)

  await pipeline.compile(graph)

  // --- ФАЗА 5: Кодогенерация JS из финального LIR-графа ---
  const defaultCodegenTarget: TargetCodegenDefinition = {
    targetId: defaultTarget.targetId,
    runtimePkg: defaultTarget.runtimePkg,
    helpersPkg: defaultTarget.helpersPkg,
    plugins: defaultTarget.codegenPlugins,
  }

  const codegenTargetsByBackend = new Map<string, TargetCodegenDefinition>()

  if (targets) {
    for (const [backend, def] of targets) {
      codegenTargetsByBackend.set(backend, {
        targetId: def.targetId,
        runtimePkg: def.runtimePkg,
        helpersPkg: def.helpersPkg,
        plugins: def.codegenPlugins,
      })
    }
  }

  const output = generateModuleCodeFromGraph(
    graph,
    uid,
    defaultCodegenTarget,
    codegenTargetsByBackend,
    mangleSymbol,
    (ast, scopeNodeId) => mirLoweringEnv.compileExpression(ast, scopeNodeId, graph).code
  )

  return {
    ...output,
    graph,
  }
}

export { CompilerPipeline } from '@/core/pipeline'
export { GraphStore } from '@/core/graph-store'
export * from '@/phases/04-lir/plugins'
export * from '@/phases/05-codegen/emit-soa'
