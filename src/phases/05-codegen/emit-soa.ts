import { GraphNode, GraphNodeId, GraphView } from '@/core/graph'
import {
  LirGuardDirtyProps,
  LirMountInstruction,
  LirMountOpProps,
  LirPatchInstruction,
  LirPatchOpProps,
  LirSubProgramProps,
  LirTemplateProps,
  LirUnmountInstruction,
  RegId,
} from '../04-lir/types'

export const tplVar = (uid: number, id: GraphNodeId): string => `__tpl_${uid}_${id}`
export const spFn = (uid: number, id: GraphNodeId): string => `__sp_${uid}_${id}`

export interface CodegenContext {
  readonly uid: number
  readonly graph: GraphView
  readonly spNode: GraphNode<'lir.SubProgram', LirSubProgramProps>
  readonly reg: (r: RegId) => string
  readonly skipParentInsert: boolean
  readonly expr: (exprId: GraphNodeId) => string
  readonly mangle: (symId: GraphNodeId) => string
  readonly line: (code: string) => void
  readonly block: (header: string, body: () => void, suffix?: string) => void
  readonly requireForHelper: (flags: number) => string
  readonly requireIfHelper: (flags: number) => string
  readonly requireRuntimeHelper: (name: string) => string
  readonly requireSfEvent: (eventName: string) => string
}

export interface CodegenPlugin {
  readonly name: string
  readonly priority: number
  readonly mount?: (inst: LirMountInstruction, ctx: CodegenContext) => boolean
  readonly patch?: (inst: LirPatchInstruction, ctx: CodegenContext) => boolean
  readonly unmount?: (inst: LirUnmountInstruction, ctx: CodegenContext) => boolean
}

export interface TargetCodegenDefinition {
  readonly targetId: string
  readonly runtimePkg?: string
  readonly helpersPkg?: string
  readonly plugins: readonly CodegenPlugin[]
}

export interface GeneratedModuleOutput {
  readonly code: string
  readonly requiredForHelpers: ReadonlySet<number>
  readonly requiredIfHelpers: ReadonlySet<number>
  readonly requiredRuntimeHelpers: ReadonlySet<string>
}

// --- ОПТИМАЛЬНАЯ НАВИГАЦИЯ ПО DOM (NavTrie: i + 1 vs N - i) ---
interface NavTrieNode {
  regName: string | null
  readonly children: Map<number, NavTrieNode>
}

export function emitNavTrie(
  rootReg: RegId,
  template: LirTemplateProps,
  targets: ReadonlyArray<{ readonly dst: RegId; readonly path: readonly number[] }>,
  ctx: CodegenContext
): void {
  if (targets.length === 0) return

  const trieRoot: NavTrieNode = { regName: ctx.reg(rootReg), children: new Map() }

  for (const item of targets) {
    let cur = trieRoot
    for (const idx of item.path) {
      let next = cur.children.get(idx)
      if (!next) {
        next = { regName: null, children: new Map() }
        cur.children.set(idx, next)
      }
      cur = next
    }
    cur.regName = ctx.reg(item.dst)
  }

  let tempId = 0
  const allocTemp = (): string => `_nav_${rootReg}_${tempId++}`

  const traverse = (
    node: NavTrieNode,
    currentPath: readonly number[],
    baseReg: string,
    pendingSteps: Array<{ readonly index: number; readonly siblingCount: number }>
  ): void => {
    const isFork = node !== trieRoot && node.children.size > 1
    let nextBase = baseReg
    let nextPending = pendingSteps

    if (node.regName !== null || isFork) {
      const varName = node.regName ?? allocTemp()
      if (pendingSteps.length > 0) {
        const navChain = pendingSteps
          .map(({ index: i, siblingCount: n }) => {
            const forwardCost = i + 1
            const backwardCost = n - i
            return forwardCost <= backwardCost
              ? `.firstChild${'.nextSibling'.repeat(i)}`
              : `.lastChild${'.previousSibling'.repeat(n - 1 - i)}`
          })
          .join('')

        const decl = node.regName ? '' : 'const '
        ctx.line(`${decl}${varName} = ${baseReg}${navChain};`)
      }
      nextBase = varName
      nextPending = []
    }

    const pathKey = currentPath.join('.')
    const siblingCount = template.siblingCounts[pathKey] ?? 1

    for (const [childIdx, childNode] of node.children) {
      traverse(childNode, [...currentPath, childIdx], nextBase, [
        ...nextPending,
        { index: childIdx, siblingCount },
      ])
    }
  }

  traverse(trieRoot, [], ctx.reg(rootReg), [])
}

// --- СИНТЕЗ SoA-ДРАЙВЕРА ДЛЯ ЦИКЛОВ ---
export function emitSoaDriverSubprogram(
  spNode: GraphNode<'lir.SubProgram', LirSubProgramProps>,
  baseCtx: CodegenContext,
  dispatchMount: (inst: LirMountInstruction, ctx: CodegenContext) => void,
  dispatchPatch: (inst: LirPatchInstruction, ctx: CodegenContext) => void
): void {
  const { uid, graph, mangle, expr, line, block } = baseCtx
  const sp = spNode.props

  const itParam = sp.ownParams[0] !== undefined ? mangle(sp.ownParams[0]) : '$it'
  const idxParam = sp.ownParams[1] !== undefined ? mangle(sp.ownParams[1]) : '$index'
  const sig = sp.capturedParams.map(mangle).join(', ')

  const patchedRegs = new Set<RegId>()
  const maskByField = new Map<string, number>()

  const inspectPatchNode = (nodeId: GraphNodeId, activeMask: number): void => {
    const node = graph.get(nodeId)

    if (!node) return

    if (node.kind === 'lir.GuardDirty') {
      const guard = node.props as LirGuardDirtyProps

      for (const childId of graph.getChildrenOf(nodeId)) {
        inspectPatchNode(childId, guard.mask)
      }

      return
    }

    if (node.kind === 'lir.PatchOp') {
      const inst = (node.props as LirPatchOpProps).instruction

      if ('target' in inst && (inst.target as number) > 0) {
        patchedRegs.add(inst.target)
      }

      if ('exprId' in inst) {
        const code = expr(inst.exprId)
        const escapedIt = itParam.replace(/\$/g, '\\$')
        const re = new RegExp(`\\b${escapedIt}\\.([a-zA-Z_$][\\w$]*)`, 'g')

        for (const m of code.matchAll(re)) {
          const field = m[1]
          maskByField.set(field, (maskByField.get(field) ?? 0) | activeMask)
        }
      }
    }
  }

  const patchRootIds = graph.getTargetsOf(spNode.id, 'patch_op')

  for (const pid of patchRootIds) {
    inspectPatchNode(pid, 0x7fffffff)
  }

  const fieldMasks = Array.from(maskByField.entries()).map(([k, m]) => `${JSON.stringify(k)}: ${m}`)
  const mountOpIds = graph.getTargetsOf(spNode.id, 'mount_op')

  const activeColRegs: number[] = []

  for (let r = 1; r < sp.registerCount; r++) {
    if (patchedRegs.has(r as RegId)) activeColRegs.push(r)
  }

  block(`function ${spFn(uid, spNode.id)}(${sig})`, () => {
    const cols: string[] = ['const __roots = []']
    for (const r of activeColRegs) {
      cols.push(`_c${r} = []`)
    }

    line(`${cols.join(', ')};`)
    line(`const __masks = { ${fieldMasks.join(', ')} };`)

    const makeRowCtx = (idxExpr: string, usePush = false): CodegenContext => ({
      ...baseCtx,
      skipParentInsert: true,
      reg: (r: RegId) => (!usePush && patchedRegs.has(r) ? `_c${r}[${idxExpr}]` : `_r${r}`),
    })

    const emitRowMountBody = (idxExpr: string, appendToParent: boolean, usePush = false): void => {
      const rowCtx = makeRowCtx(idxExpr, usePush)

      if (sp.registerCount > 0) line(`let _r0;`)

      for (const opId of mountOpIds) {
        const opNode = graph.get(opId)

        if (opNode?.kind === 'lir.MountOp') {
          dispatchMount((opNode.props as LirMountOpProps).instruction, rowCtx)
        }
      }

      if (usePush) {
        for (const r of activeColRegs) {
          line(`_c${r}.push(_r${r});`)
        }

        line(`__roots.push(_r0);`)
      } else {
        line(`__roots[${idxExpr}] = _r0;`)
      }

      if (appendToParent) {
        line(`$parent.appendChild(_r0);`)
      } else {
        line(`return _r0;`)
      }
    }

    const declareLocalTempRegs = (includeAll = false): void => {
      const locals: string[] = []

      for (let r = 1; r < sp.registerCount; r++) {
        if (includeAll || !patchedRegs.has(r as RegId)) {
          locals.push(`_r${r}`)
        }
      }

      if (locals.length > 0) {
        line(`let ${locals.join(', ')};`)
      }
    }

    // 1. Одиночное создание (для insert / точечного добавления)
    block(`function create(${itParam}, ${idxParam})`, () => {
      declareLocalTempRegs(false)
      emitRowMountBody(idxParam, false, false)
    })

    const emitPatchOps = (idxExpr: string, maskVar: string): void => {
      const rowCtx = makeRowCtx(idxExpr)
      line(`const _r0 = __roots[${idxExpr}];`)

      const emitNode = (nodeId: GraphNodeId): void => {
        const node = graph.get(nodeId)

        if (!node) return

        if (node.kind === 'lir.GuardDirty') {
          const guard = node.props as LirGuardDirtyProps

          block(`if (${maskVar} & ${guard.mask})`, () => {
            for (const childId of graph.getChildrenOf(nodeId)) {
              emitNode(childId)
            }
          })

          return
        }

        if (node.kind === 'lir.PatchOp') {
          dispatchPatch((node.props as LirPatchOpProps).instruction, rowCtx)
        }
      }

      for (const pid of patchRootIds) {
        emitNode(pid)
      }
    }

    // 2. Батч-создание (горячий цикл для create 1000 / 10000 / append / replace)
    block(`function mountBatch($parent, __src, __start, __end)`, () => {
      line(`if (__end <= __start) return;`)
      line(`const __isArr = Array.isArray(__src);`)

      block('if (__isArr)', () => {
        block(`for (let ${idxParam} = __start; ${idxParam} < __end; ${idxParam}++)`, () => {
          line(`const ${itParam} = __src[${idxParam}];`)
          declareLocalTempRegs(true)
          emitRowMountBody(idxParam, true, true)
        })
      })

      block('else', () => {
        block(`for (let ${idxParam} = __start; ${idxParam} < __end; ${idxParam}++)`, () => {
          line(`const ${itParam} = __src.at(${idxParam});`)
          declareLocalTempRegs(true)
          emitRowMountBody(idxParam, true, true)
        })
      })
    })

    // 3. Точечный патч одной строки по индексу и маске
    block(`function patch(${idxParam}, _dirty, ${itParam})`, () => {
      emitPatchOps(idxParam, '_dirty')
    })

    // 3.1. Батч-патч обновлённых строк без повторного lookup маски по ключу поля
    block(`function patchBatch(__uIds, __uKeys, __uItems, __uLen)`, () => {
      line(`let __prevKey = '', __prevMask = 0x7fffffff;`)
      block(`for (let __k = 0; __k < __uLen; __k++)`, () => {
        line(`const __key = __uKeys[__k];`)
        line(`if (__key !== __prevKey) { __prevKey = __key; __prevMask = __key ? (__masks[__key] ?? 0x7fffffff) : 0x7fffffff; }`)
        line(`const ${idxParam} = __uIds[__k], ${itParam} = __uItems[__k];`)
        emitPatchOps(idxParam, '__prevMask')
      })
    })

    // 4. Удаление без аллокации от Array.prototype.splice
    block(`function remove(idx)`, () => {
      line(`const __nextLen = __roots.length - 1;`)
      line(`__roots.copyWithin(idx, idx + 1); __roots.length = __nextLen;`)

      for (const r of activeColRegs) {
        line(`_c${r}.copyWithin(idx, idx + 1); _c${r}.length = __nextLen;`)
      }
    })

    // 5. Оптимизированный swap без .nextSibling и с fast-path для соседних строк
    block(`function swap($parent, i, j)`, () => {
      line(`if (i === j) return;`)
      line(`if (i > j) { const _t = i; i = j; j = _t; }`)
      line(`const __rowA = __roots[i], __rowB = __roots[j];`)
      line(`__roots[i] = __rowB; __roots[j] = __rowA;`)

      for (const r of activeColRegs) {
        line(`const _t${r} = _c${r}[i]; _c${r}[i] = _c${r}[j]; _c${r}[j] = _t${r};`)
      }

      block(`if (j === i + 1)`, () => {
        line(`$parent.insertBefore(__rowB, __rowA);`)
      }, ' else {')
      line(`  const __afterB = __roots[j + 1] ?? null;`)
      line(`  $parent.insertBefore(__rowB, __roots[i + 1]);`)
      line(`  $parent.insertBefore(__rowA, __afterB);`)
      line(`}`)
    })

    // 6. Вставка без аллокации от Array.prototype.splice
    block(`function insert(idx, ${itParam}, ${idxParam})`, () => {
      line(`const __oldLen = __roots.length;`)

      block(`if (idx < __oldLen)`, () => {
        declareLocalTempRegs(false)
        line(`__roots.push(__roots[__oldLen - 1]); __roots.copyWithin(idx + 1, idx, __oldLen - 1);`)

        for (const r of activeColRegs) {
          line(`_c${r}.push(_c${r}[__oldLen - 1]); _c${r}.copyWithin(idx + 1, idx, __oldLen - 1);`)
        }

        emitRowMountBody('idx', false, false)
      })

      block('else', () => {
        declareLocalTempRegs(true)
        emitRowMountBody('idx', false, true)
      })
    })

    // 7. Мгновенная очистка
    block(`function clear()`, () => {
      line(`__roots.length = 0;`)

      for (const r of activeColRegs) {
        line(`_c${r}.length = 0;`)
      }
    })

    line(`return { __roots, __masks, create, mountBatch, patch, patchBatch, remove, swap, insert, clear, unmount: clear };`)
  })
}


