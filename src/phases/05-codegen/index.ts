import { generate, types } from '@babel/core'
import { GraphNode, GraphNodeId, GraphView } from '@/core/graph'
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
import { DELEGATED_EVENTS } from '@/phases/05-codegen/dom-plugin'

export function generateModuleCodeFromGraph(
  graph: GraphView,
  uid: number,
  defaultTarget: TargetCodegenDefinition,
  targetsByBackend: ReadonlyMap<string, TargetCodegenDefinition>,
  mangleSymbol: (symId: GraphNodeId) => string,
  rewriteExpr?: (ast: types.Expression, scopeNodeId: GraphNodeId) => string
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

  const formatInitAst = (ast: types.Expression | undefined, scopeNodeId: GraphNodeId): string => {
    if (!ast) return 'undefined'
    if (rewriteExpr) return rewriteExpr(ast, scopeNodeId)

    return generate(ast, { compact: true }).code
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

  // 2. Реактивные переменные уровня модуля ($root и статически заинлайненные $self)
  const isModuleScopedReactiveVar = (symId: GraphNodeId): boolean => {
    const ctxTargetId = graph.getTargetsOf(symId, 'binds_to')[0]
    if (ctxTargetId === undefined) return true

    const ctxNode = graph.get(ctxTargetId)
    if ((ctxNode?.props as { kind?: string } | undefined)?.kind === 'root_ctx') {
      return true
    }

    for (const spNode of graph.getNodesByKind('lir.SubProgram')) {
      const spProps = spNode.props as LirSubProgramProps
      if (spProps.contextSymbolId === ctxTargetId) {
        if (
          spProps.kind === 'loop-item' ||
          spProps.kind === 'soa-driver' ||
          spProps.kind === 'component'
        ) {
          return false
        }
      }
    }

    return true
  }

  let hasModuleVars = false

  for (const symNode of graph.getNodesByKind('hir.Symbol')) {
    const symProps = symNode.props as {
      kind?: string
      initAst?: types.Expression
    }

    if (symProps.kind !== 'reactive_var') continue

    if (!isModuleScopedReactiveVar(symNode.id)) continue

    const varName = mangleSymbol(symNode.id)
    const initCode = formatInitAst(symProps.initAst, symNode.id)

    line(`let ${varName} = ${initCode};`)

    hasModuleVars = true
  }

  if (hasModuleVars) line(String())

  // 3. Верхнеуровневый JS-код модуля (lir.RawJs)
  for (const rawNode of graph.getNodesByKind('lir.RawJs')) {
    const code = (rawNode.props as { code?: string }).code

    if (code) {
      line(code)
      line(String())
    }
  }

  // 4. Плоский вывод всех LIR-подпрограмм (Lambda Lifting)
  const subprograms = Array.from(graph.getNodesByKind('lir.SubProgram')) as GraphNode<
    'lir.SubProgram',
    LirSubProgramProps
  >[]

  // Предварительно собираем все события модуля из lir.MountOp, чтобы mount_app знал о них даже до генерации дочерних SubProgram
  for (const opNode of graph.getNodesByKind('lir.MountOp')) {
    const inst = (opNode.props as LirMountOpProps).instruction

    if (inst.op === 'SET_EXPR_ATTR' && (inst.targetKind === 'event' || inst.targetKind === 'sf_event')) {
      requiredSfEvents.add(inst.name)
    }
  }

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
      // Локальные $self-переменные для динамических инстансов (циклы и рекурсивные компоненты)
      // Локальные $self-переменные для динамических инстансов (циклы и рекурсивные компоненты)
      if (
        sp.kind === 'loop-item' ||
        sp.kind === 'soa-driver' ||
        sp.kind === 'component'
      ) {
        for (const symNode of graph.getNodesByKind('hir.Symbol')) {
          const symProps = symNode.props as {
            kind?: string
            initAst?: types.Expression
          }

          if (symProps.kind !== 'reactive_var') continue

          const ctxTargetId = graph.getTargetsOf(symNode.id, 'binds_to')[0]
          const ctxKind = ctxTargetId !== undefined
            ? (graph.get(ctxTargetId)?.props as { kind?: string } | undefined)?.kind
            : undefined

          if (ctxKind !== 'root_ctx' && ctxTargetId === sp.contextSymbolId) {
            const varName = mangleSymbol(symNode.id)
            const initCode = formatInitAst(symProps.initAst, symNode.id)
            line(`let ${varName} = ${initCode};`)
          }
        }
      }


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

      if (isEntry) {
        for (const ev of requiredSfEvents) {
          if (DELEGATED_EVENTS.has(ev)) {
            line(`$parent.addEventListener(${JSON.stringify(ev)}, __sf_${ev});`)
          }
        }
      }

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

      if (isEntry && requiredSfEvents.size > 0) {
        line('__sf_root_update = _update;')
      }

      line('return _update;')
    })

    line(String())
  }

  // 5. Заголовок файла (внешние импорты, синтезированные хелперы и expando-диспетчеры событий)
  const imports: string[] = []
  const namedByPkg = new Map<string, Set<string>>()

  for (const impNode of graph.getNodesByKind('lir.Import')) {
    const imp = impNode.props as {
      status?: string
      source?: string
      specifier?: string
      importedName?: string
      localName?: string
    }

    const pkg = imp.source ?? imp.specifier

    if (!pkg || !imp.localName) continue

    if (imp.importedName === 'default') {
      imports.push(`import ${imp.localName} from ${JSON.stringify(pkg)};`)
    } else if (imp.importedName === '*') {
      imports.push(`import * as ${imp.localName} from ${JSON.stringify(pkg)};`)
    } else {
      const spec =
        imp.importedName && imp.importedName !== imp.localName
          ? `${imp.importedName} as ${imp.localName}`
          : imp.localName
      const set = namedByPkg.get(pkg) ?? new Set<string>()
      set.add(spec)
      namedByPkg.set(pkg, set)
    }
  }

  for (const [pkg, specs] of namedByPkg) {
    imports.push(`import { ${Array.from(specs).join(', ')} } from ${JSON.stringify(pkg)};`)
  }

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

  const sfDispatchers: string[] = []

  if (requiredSfEvents.size > 0) {
    sfDispatchers.push('let __sf_root_update = null;')

    for (const ev of requiredSfEvents) {
      if (DELEGATED_EVENTS.has(ev)) {
        sfDispatchers.push(
          `function __sf_${ev}(e) { let _cur = e.target; const _bound = e.currentTarget; while (_cur && _cur !== _bound) { if (_cur.$$${ev}) { const _res = _cur.$$${ev}_d !== undefined ? _cur.$$${ev}(_cur.$$${ev}_d, e) : _cur.$$${ev}(e); if (__sf_root_update) __sf_root_update(0x7fffffff); return _res; } _cur = _cur.parentNode; } }`
        )
      } else {
        sfDispatchers.push(
          `function __sf_${ev}(e) { const _res = this.$$${ev}_d !== undefined ? this.$$${ev}(this.$$${ev}_d, e) : this.$$${ev}(e); if (__sf_root_update) __sf_root_update(0x7fffffff); return _res; }`
        )
      }
    }
  }

  const headerParts = [...imports, ...sfDispatchers]
  const header = headerParts.length > 0 ? `${headerParts.join('\n')}\n\n` : ''

  return {
    code: `${header}${lines.join('\n')}`,
    requiredForHelpers,
    requiredIfHelpers,
    requiredRuntimeHelpers,
  }
}
