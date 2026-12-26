import { GraphNode, GraphNodeId, GraphView } from '@/core/graph'
import { HirRawJsProps, HirSymbolProps } from '../02-hir/types'
import {
  LirExprProps,
  LirGuardDirtyProps,
  LirMountInstruction,
  LirMountOpProps,
  LirPatchInstruction,
  LirPatchOpProps,
  LirSubProgramProps,
  LirTemplateProps,
  LirUnmountInstruction,
  LirUnmountOpProps,
  RegId,
} from '../04-lir/types'
import {
  CodegenContext,
  CodegenPlugin,
  emitSoaDriverSubprogram,
  GeneratedModuleOutput,
  spFn,
  TargetCodegenDefinition,
  tplVar,
} from './emit-soa'

export function generateModuleCodeFromGraph(
  graph: GraphView,
  uid: number,
  defaultTarget: TargetCodegenDefinition,
  targetsByBackend: ReadonlyMap<string, TargetCodegenDefinition>,
  mangleSymbol: (symId: GraphNodeId) => string
): GeneratedModuleOutput {
  const lines: string[] = []
  let indent = 0

  const line = (text: string): void => {
    lines.push(`${'  '.repeat(indent)}${text}`)
  }

  const block = (header: string, body: () => void, suffix = ''): void => {
    line(`${header} {`)
    indent++
    body()
    indent--
    line(`}${suffix}`)
  }

  const requiredForHelpers = new Set<number>()
  const requiredIfHelpers = new Set<number>()
  const requiredRuntimeHelpers = new Set<string>()
  const requiredSfEvents = new Set<string>()

  const resolveExpr = (exprId: GraphNodeId): string => {
    const node = graph.get(exprId)
    return node?.kind === 'lir.Expr' ? (node.props as LirExprProps).code : 'undefined'
  }

  const getSortedPlugins = (backend: string): readonly CodegenPlugin[] => {
    const target = targetsByBackend.get(backend) ?? defaultTarget
    return [...target.plugins].sort((a, b) => b.priority - a.priority)
  }

  // 1. Инициализация всех дедуплицированных <template> на уровне модуля
  const templates = Array.from(graph.getNodesByKind('lir.Template'))

  for (const tmplNode of templates) {
    const props = tmplNode.props as LirTemplateProps
    line(`const ${tplVar(uid, tmplNode.id)} = document.createElement('template');`)
    line(`${tplVar(uid, tmplNode.id)}.innerHTML = ${JSON.stringify(props.html)};`)
  }

  if (templates.length > 0) line(String())

  for (const rawNode of graph.getNodesByKind('lir.RawJs')) {
    const code = (rawNode.props as { code?: string }).code

    if (code) {
      line(code)
      line(String())
    }
  }

  // 2. Плоский вывод всех LIR-подпрограмм (Lambda Lifting)
  const subprograms = Array.from(graph.getNodesByKind('lir.SubProgram')) as GraphNode<
    'lir.SubProgram',
    LirSubProgramProps
  >[]

  for (const spNode of subprograms) {
    const sp = spNode.props
    const plugins = getSortedPlugins(sp.backend)

    const ctx: CodegenContext = {
      uid,
      graph,
      spNode,
      reg: (r: RegId) => `_r${r}`,
      skipParentInsert: false,
      expr: resolveExpr,
      mangle: mangleSymbol,
      line,
      block,
      requireForHelper: (flags) => {
        requiredForHelpers.add(flags)
        return `__for_${flags}`
      },
      requireIfHelper: (flags) => {
        requiredIfHelpers.add(flags)
        return `__if_${flags}`
      },
      requireRuntimeHelper: (name) => {
        requiredRuntimeHelpers.add(name)
        return name
      },
      requireSfEvent: (eventName) => {
        requiredSfEvents.add(eventName)
        return `__sf_${eventName}`
      },
    }

    const dispatchMount = (inst: LirMountInstruction, activeCtx: CodegenContext): void => {
      for (const p of plugins) {
        if (p.mount?.(inst, activeCtx)) return
      }

      throw new Error(`[Codegen] No plugin handled mount op "${inst.op}" in backend "${sp.backend}"`)
    }

    const dispatchPatch = (inst: LirPatchInstruction, activeCtx: CodegenContext): void => {
      for (const p of plugins) {
        if (p.patch?.(inst, activeCtx)) return
      }

      throw new Error(`[Codegen] No plugin handled patch op "${inst.op}" in backend "${sp.backend}"`)
    }

    const dispatchUnmount = (inst: LirUnmountInstruction, activeCtx: CodegenContext): void => {
      for (const p of plugins) {
        if (p.unmount?.(inst, activeCtx)) return
      }

      throw new Error(`[Codegen] No plugin handled unmount op "${inst.op}" in backend "${sp.backend}"`)
    }

    if (sp.kind === 'soa-driver') {
      emitSoaDriverSubprogram(spNode, ctx, dispatchMount, dispatchPatch)
      line(String())
      continue
    }

    const sigParts: string[] = ['$parent']

    if (sp.needsBefore) sigParts.push('$before')

    sigParts.push(...sp.ownParams.map(mangleSymbol), ...sp.capturedParams.map(mangleSymbol))

    const isEntry = sp.kind === 'root'
    const fnHeader = isEntry ? `export function mount_app` : `function ${spFn(uid, spNode.id)}`

    block(`${fnHeader}(${sigParts.join(', ')})`, () => {
      if (sp.registerCount > 0) {
        const regs = Array.from({ length: sp.registerCount }, (_, r) => `_r${r}`)
        line(`let ${regs.join(', ')};`)
      }

      for (const opId of graph.getTargetsOf(spNode.id, 'mount_op')) {
        const opNode = graph.get(opId)

        if (opNode?.kind === 'lir.MountOp') {
          dispatchMount((opNode.props as LirMountOpProps).instruction, ctx)
        }
      }

      const emitPatchNode = (nodeId: GraphNodeId): void => {
        const node = graph.get(nodeId)

        if (!node) return

        if (node.kind === 'lir.GuardDirty') {
          const guard = node.props as LirGuardDirtyProps

          block(`if (_dirty & ${guard.mask})`, () => {
            for (const childId of graph.getChildrenOf(nodeId)) {
              emitPatchNode(childId)
            }
          })

          return
        }

        if (node.kind === 'lir.PatchOp') {
          dispatchPatch((node.props as LirPatchOpProps).instruction, ctx)
        }
      }

      const paramNames = [...sp.ownParams, ...sp.capturedParams].map(mangleSymbol)
      const updateParams =
        paramNames.length > 0
          ? ['_dirty = 0x7fffffff', ...paramNames.map((p) => `__next_${p} = ${p}`)]
          : ['_dirty = 0x7fffffff']

      block(`const _update = (${updateParams.join(', ')}) =>`, () => {
        for (const p of paramNames) {
          line(`${p} = __next_${p};`)
        }

        for (const pid of graph.getTargetsOf(spNode.id, 'patch_op')) {
          emitPatchNode(pid)
        }
      }, ';')

      const unmountOpIds = graph.getTargetsOf(spNode.id, 'unmount_op')

      if (unmountOpIds.length > 0) {
        block(`_update.unmount = () =>`, () => {
          for (let i = unmountOpIds.length - 1; i >= 0; i--) {
            const opNode = graph.get(unmountOpIds[i])
            if (opNode?.kind === 'lir.UnmountOp') {
              dispatchUnmount((opNode.props as LirUnmountOpProps).instruction, ctx)
            }
          }
        }, ';')
      }

      line('return _update;')
    })

    line(String())
  }

  // 3. Верхнеуровневый JS (hir.RawJs) + подстановка фабрик локальных $(...) скоупов
  const rawJsNodes = Array.from(graph.getNodesByKind('hir.RawJs')).sort(
    (a, b) => (a.props as HirRawJsProps).order - (b.props as HirRawJsProps).order
  )

  const topLevelLines: string[] = []

  for (const rawNode of rawJsNodes) {
    let code = (rawNode.props as HirRawJsProps).code

    for (const targetId of graph.getTargetsOf(rawNode.id, 'binds_to')) {
      const target = graph.get(targetId)
      if (target?.kind === 'lir.SubProgram') {
        const subSp = target.props as LirSubProgramProps
        const selfName = mangleSymbol(subSp.contextSymbolId)
        const caps =
          subSp.capturedParams.length > 0
            ? `, ${subSp.capturedParams
              .map((symId) => {
                const symInfo = graph.get(symId)?.props as HirSymbolProps | undefined
                const name = mangleSymbol(symId)
                return symInfo?.kind === 'binding' ? `() => ${name}` : name
              })
              .join(', ')}`
            : ''

        const factoryCode = `(($p, $b) => { ${selfName} = ${spFn(uid, target.id)}($p, $b, (d) => ${selfName}?.(d)${caps}); return ${selfName}; })`
        code = code.replace(`__SF_LOCAL_SCOPE__(${target.id})`, factoryCode)
      }
    }

    topLevelLines.push(code)
  }

  // 4. Заголовок файла (импорты синтезированных хелперов и рантайма + диспетчеры событий)
  const imports: string[] = []
  const specialized = [
    ...Array.from(requiredForHelpers).map((f) => `__for_${f}`),
    ...Array.from(requiredIfHelpers).map((f) => `__if_${f}`),
  ]

  if (specialized.length > 0) {
    imports.push(
      `import { ${specialized.join(', ')} } from ${JSON.stringify(defaultTarget.helpersPkg ?? 'stillflow:helpers')};`
    )
  }

  if (requiredRuntimeHelpers.size > 0) {
    imports.push(
      `import { ${Array.from(requiredRuntimeHelpers).join(', ')} } from ${JSON.stringify(defaultTarget.runtimePkg ?? '@stillflow/engine')};`
    )
  }

  const sfDispatchers = Array.from(requiredSfEvents).map(
    (ev) => `function __sf_${ev}(e) { return this.$$${ev}(e, this.$$${ev}_d); }`
  )

  const headerParts = [...imports, ...sfDispatchers]
  const header = headerParts.length > 0 ? `${headerParts.join('\n')}\n\n` : ''

  return {
    code: `${header}${lines.join('\n')}\n\n${topLevelLines.join('\n')}`,
    requiredForHelpers,
    requiredIfHelpers,
    requiredRuntimeHelpers,
  }
}
