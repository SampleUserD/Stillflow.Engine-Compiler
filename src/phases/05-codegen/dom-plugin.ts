import {
  LirMountInstruction,
  LirPatchInstruction,
  LirTemplateProps,
  LirUnmountInstruction,
  RegId,
  ForFlags,
  IfFlags
} from '../04-lir/types'
import { CodegenContext, CodegenPlugin, emitNavTrie, spFn, tplVar } from './emit-soa'

export const DELEGATED_EVENTS = new Set([
  'click',
  'dblclick',
  'mousedown',
  'mouseup',
  'mousemove',
  'keydown',
  'keyup',
  'keypress',
  'input',
  'change',
  'submit',
  'contextmenu',
  'touchstart',
  'touchend',
])

const fmtParent = (parent: RegId | '$parent', reg: (r: RegId) => string): string =>
  parent === '$parent' ? '$parent' : reg(parent)

/** Вставляет смонтированный DOM-узел с учётом режима batch-рендера, $before и hasNextSibling */
function emitNodeInsert(
  nodeExpr: string,
  parent: RegId | '$parent',
  ctx: CodegenContext
): void {
  if (ctx.skipParentInsert) return

  const p = fmtParent(parent, ctx.reg)
  const useBefore = parent === '$parent' && ctx.spNode.props.needsBefore

  if (useBefore) {
    ctx.line(`$before ? ${p}.insertBefore(${nodeExpr}, $before) : ${p}.appendChild(${nodeExpr});`)
  } else {
    ctx.line(`${p}.appendChild(${nodeExpr});`)
  }
}

/** Привязывает атрибут, DOM-свойство или expando-обработчик события без создания лишних замыканий */
function emitAttrOrEvent(
  targetExpr: string,
  targetKind: 'attr' | 'prop' | 'event' | 'sf_event' | 'mount' | 'text',
  name: string,
  exprCode: string,
  ctx: CodegenContext
): void {
  if (targetKind === 'event' || targetKind === 'sf_event') {
    const dispatcher = ctx.requireSfEvent(name)

    ctx.line(`${targetExpr}.$$${name} = ${exprCode};`)

    if (!DELEGATED_EVENTS.has(name)) {
      ctx.line(`${targetExpr}.addEventListener(${JSON.stringify(name)}, ${dispatcher});`)
    }

    return
  }

  if (targetKind === 'prop') {
    ctx.line(`${targetExpr}.${name} = ${exprCode};`)
    return
  }

  ctx.line(`${targetExpr}.setAttribute(${JSON.stringify(name)}, ${exprCode});`)
}

// --- ПЛАГИН 1: dom-templates-codegen (priority: 20 — клонирование <template>, NavTrie и SoA-циклы) ---
export const domTemplatesCodegenPlugin: CodegenPlugin = {
  name: 'dom-templates-codegen',
  priority: 20,

  mount(inst: LirMountInstruction, ctx: CodegenContext): boolean {
    if (inst.op === 'CLONE_TEMPLATE') {
      const tmplNode = ctx.graph.get(inst.templateId)
      const tmplProps = tmplNode?.props as LirTemplateProps | undefined
      const dst = ctx.reg(inst.dst)

      ctx.line(`${dst} = ${tplVar(ctx.uid, inst.templateId)}.content.firstChild.cloneNode(true);`)

      if (tmplProps && inst.targets.length > 0) {
        emitNavTrie(inst.dst, tmplProps, inst.targets, ctx)
      }

      emitNodeInsert(dst, inst.parent, ctx)
      return true
    }

    if (inst.op === 'SET_TEXT') {
      ctx.line(`${ctx.reg(inst.dst)}.data = ${ctx.expr(inst.exprId)};`)
      return true
    }

    if (inst.op === 'SET_EXPR_ATTR') {
      emitAttrOrEvent(
        ctx.reg(inst.target),
        inst.targetKind,
        inst.name,
        ctx.expr(inst.exprId),
        ctx
      )

      return true
    }

    return false
  },

  patch(inst: LirPatchInstruction, ctx: CodegenContext): boolean {
    if (inst.op === 'PATCH_TEXT') {
      ctx.line(`${ctx.reg(inst.target)}.data = ${ctx.expr(inst.exprId)};`)
      return true
    }

    if (inst.op === 'PATCH_ATTR') {
      if (inst.targetKind === 'prop') {
        ctx.line(`${ctx.reg(inst.target)}.${inst.name} = ${ctx.expr(inst.exprId)};`)
      } else {
        ctx.line(`${ctx.reg(inst.target)}.setAttribute(${JSON.stringify(inst.name)}, ${ctx.expr(inst.exprId)});`)
      }

      return true
    }

    return false
  },
}

// --- ПЛАГИН 2: dom-elements-codegen (priority: 10 — императивные элементы и текстовые ноды) ---
export const domElementsCodegenPlugin: CodegenPlugin = {
  name: 'dom-elements-codegen',
  priority: 10,

  mount(inst: LirMountInstruction, ctx: CodegenContext): boolean {
    if (inst.op === 'CREATE_ELEMENT') {
      const dst = ctx.reg(inst.dst)
      ctx.line(`${dst} = document.createElement(${JSON.stringify(inst.tag)});`)
      emitNodeInsert(dst, inst.parent, ctx)
      return true
    }

    if (inst.op === 'CREATE_TEXT') {
      const dst = ctx.reg(inst.dst)
      ctx.line(`${dst} = document.createTextNode(${ctx.expr(inst.exprId)});`)

      emitNodeInsert(dst, inst.parent, ctx)

      return true
    }

    if (inst.op === 'SET_STATIC_ATTR') {
      const target = ctx.reg(inst.target)

      if (inst.value) {
        ctx.line(`${target}.setAttribute(${JSON.stringify(inst.name)}, "");`)
      } else {
        ctx.line(`${target}.removeAttribute(${JSON.stringify(inst.name)});`)
      }

      return true
    }

    return false
  },
}

// --- ПЛАГИН 3: dom-control-flow-codegen (priority: 10 — специализированные __for_*, __if_*, рекурсивные вызовы) ---
export const domControlFlowCodegenPlugin: CodegenPlugin = {
  name: 'dom-control-flow-codegen',
  priority: 10,

  mount(inst: LirMountInstruction, ctx: CodegenContext): boolean {
    if (inst.op === 'MOUNT_FOR') {
      const helper = ctx.requireForHelper(inst.flags)
      const p = fmtParent(inst.parent, ctx.reg)
      const isSoa = (inst.flags & ForFlags.IS_SOA) !== 0
      const isExclusive = (inst.flags & ForFlags.IS_EXCLUSIVE) !== 0
      const itemSp = ctx.graph.get(inst.itemSpId)
      const captured = ((itemSp?.props as { capturedParams?: readonly number[] } | undefined)?.capturedParams ?? [])
        .map((id) => ctx.mangle(id as any))

      const driverFn =
        captured.length > 0
          ? isSoa
            ? `() => ${spFn(ctx.uid, inst.itemSpId)}(${captured.join(', ')})`
            : `($p, $b, $it, $idx) => ${spFn(ctx.uid, inst.itemSpId)}($p, $b, $it, $idx, ${captured.join(', ')})`
          : spFn(ctx.uid, inst.itemSpId)

      const collCode = ctx.expr(inst.collectionExprId)

      if (isExclusive) {
        ctx.line(`${ctx.reg(inst.stateReg)} = ${helper}(${p}, ${collCode}, ${driverFn});`)
      } else {
        const anchorVar = `_anc_${inst.stateReg}`
        ctx.line(`const ${anchorVar} = document.createComment('');`)

        emitNodeInsert(anchorVar, inst.parent, ctx)

        ctx.line(`${ctx.reg(inst.stateReg)} = ${helper}(${anchorVar}, ${collCode}, ${driverFn});`)
      }

      ctx.line(`${ctx.reg(inst.stateReg)}(0x7fffffff);`)

      return true
    }

    if (inst.op === 'MOUNT_IF') {
      const helper = ctx.requireIfHelper(inst.flags)
      const p = fmtParent(inst.parent, ctx.reg)
      const isExclusive = (inst.flags & IfFlags.IS_EXCLUSIVE) !== 0

      const branchesCode = inst.branches
        .map((b) => {
          const spNode = ctx.graph.get(b.spId)
          const spProps = spNode?.props as { needsBefore?: boolean; capturedParams?: readonly number[] } | undefined
          const captured = (spProps?.capturedParams ?? []).map((id) => ctx.mangle(id as any))
          const extraArgs = captured.length > 0 ? `, ${captured.join(', ')}` : ''
          const condFn = b.condExprId !== null ? `() => Boolean(${ctx.expr(b.condExprId)})` : 'null'

          return spProps?.needsBefore
            ? `{ cond: ${condFn}, mount: ($p, $b) => ${spFn(ctx.uid, b.spId)}($p, $b${extraArgs}) }`
            : `{ cond: ${condFn}, mount: ($p) => ${spFn(ctx.uid, b.spId)}($p${extraArgs}) }`
        })
        .join(', ')

      if (isExclusive) {
        ctx.line(`${ctx.reg(inst.stateReg)} = ${helper}(${p}, [${branchesCode}]);`)
      } else {
        const anchorVar = `_anc_${inst.stateReg}`

        ctx.line(`const ${anchorVar} = document.createComment('');`)

        emitNodeInsert(anchorVar, inst.parent, ctx)

        ctx.line(`${ctx.reg(inst.stateReg)} = ${helper}(${anchorVar}, [${branchesCode}]);`)
      }

      ctx.line(`${ctx.reg(inst.stateReg)}(0x7fffffff);`)
      return true
    }

    if (inst.op === 'MOUNT_CALL') {
      const p = fmtParent(inst.parent, ctx.reg)
      const beforeArg = inst.parent === '$parent' && ctx.spNode.props.needsBefore ? '$before' : 'null'
      const args = inst.argExprIds.map((id) => ctx.expr(id))
      const callArgs = [p, beforeArg, ...args].join(', ')

      ctx.line(`${ctx.reg(inst.stateReg)} = ${spFn(ctx.uid, inst.calleeSpId)}(${callArgs});`)

      return true
    }

    if (inst.op === 'MOUNT_DYNAMIC') {
      const mountHelper = ctx.requireRuntimeHelper('__mount_dynamic')
      const p = fmtParent(inst.parent, ctx.reg)
      const anchorVar = `_anc_${inst.stateReg}`

      ctx.line(`const ${anchorVar} = document.createComment('');`)
      emitNodeInsert(anchorVar, inst.parent, ctx)
      ctx.line(`${ctx.reg(inst.stateReg)} = ${mountHelper}(${p}, ${anchorVar}, () => ${ctx.expr(inst.exprId)});`)
      return true
    }

    return false
  },

  patch(inst: LirPatchInstruction, ctx: CodegenContext): boolean {
    if (inst.op === 'PATCH_FOR') {
      ctx.line(`${ctx.reg(inst.stateReg)}(_dirty);`)
      return true
    }

    if (inst.op === 'PATCH_IF') {
      const allCaptured = new Set<string>()
      for (const b of inst.branches) {
        const spNode = ctx.graph.get(b.spId)
        const captured = ((spNode?.props as { capturedParams?: readonly number[] } | undefined)?.capturedParams ?? [])
          .map((id) => ctx.mangle(id as any))
        for (const name of captured) allCaptured.add(name)
      }
      const extraArgs = allCaptured.size > 0 ? `, ${Array.from(allCaptured).join(', ')}` : ''
      ctx.line(`${ctx.reg(inst.stateReg)}(_dirty${extraArgs});`)
      return true
    }

    if (inst.op === 'PATCH_CALL') {
      const args = inst.argExprIds.map((id) => ctx.expr(id))
      ctx.line(`${ctx.reg(inst.stateReg)}(_dirty${args.length > 0 ? ', ' + args.join(', ') : ''});`)
      return true
    }

    if (inst.op === 'PATCH_DYNAMIC') {
      ctx.line(`${ctx.reg(inst.stateReg)}.patch(_dirty);`)
      return true
    }

    return false
  },

  unmount(inst: LirUnmountInstruction, ctx: CodegenContext): boolean {
    if (inst.op === 'UNMOUNT_STATE') {
      ctx.line(`${ctx.reg(inst.stateReg)}.unmount();`)
      return true
    }

    return false
  },
}

/** Готовый упорядоченный набор плагинов кодогенерации для DOM-таргета */
export const DEFAULT_DOM_CODEGEN_PLUGINS: readonly CodegenPlugin[] = [
  domTemplatesCodegenPlugin,
  domElementsCodegenPlugin,
  domControlFlowCodegenPlugin,
]
