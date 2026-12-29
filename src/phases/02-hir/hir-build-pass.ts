import { generate, types } from '@babel/core'
import { GraphMutator, GraphNodeId } from '@/core/graph'
import { Rule } from '@/core/rule'
import { RuleSet } from '@/core/rule-set'
import { Specification } from '@/core/specification'
import { HirImportProps, HirModuleProps } from '../01-module-graph/types'
import { collectDepsFromAst, GraphLexicalScope } from './hir-scope-helpers'
import {
  HirAttribute,
  HirComponentCallProps,
  HirElementProps,
  HirForProps,
  HirIfProps,
  HirMountProps,
  HirRawJsProps,
  HirScopeProps,
  HirSymbolProps,
  HirTargetProps,
  HirTextProps,
} from './types'

function getTagName(el: types.JSXElement): string {
  const name = el.openingElement.name
  if (types.isJSXIdentifier(name)) return name.name
  if (types.isJSXNamespacedName(name)) return `${name.namespace.name}:${name.name.name}`
  return generate(name).code
}

function getAttrExpr(attr: types.JSXAttribute): types.Expression | null {
  if (!attr.value) return null
  if (types.isStringLiteral(attr.value)) return attr.value
  if (types.isJSXExpressionContainer(attr.value) && !types.isJSXEmptyExpression(attr.value.expression)) {
    return attr.value.expression
  }

  return null
}

/** Разбирает JSX-узлы и привязывает их в GraphStore к parentId */
function lowerJsxChildren(
  children: readonly types.JSXElement['children'][number][],
  parentId: GraphNodeId,
  scope: GraphLexicalScope,
  ctx: GraphMutator
): void {
  for (let i = 0; i < children.length;) {
    const child = children[i]

    // 1. Статический текст
    if (types.isJSXText(child)) {
      const cleaned = child.value.includes('\n')
        ? child.value.split('\n').map((l) => l.trim()).filter(Boolean).join(' ')
        : child.value

      if (cleaned.length > 0) {
        const txt = ctx.add<string, HirTextProps>('HIR', 'hir.Text', {
          exprAst: types.stringLiteral(cleaned),
          isTainted: false,
        })

        ctx.appendNode(parentId, txt.id)
      }

      i++

      continue
    }

    // 2. Динамическое выражение {expr}
    if (types.isJSXExpressionContainer(child)) {
      if (!types.isJSXEmptyExpression(child.expression)) {
        const deps = collectDepsFromAst(child.expression, scope)
        const txt = ctx.add<string, HirTextProps>('HIR', 'hir.Text', {
          exprAst: child.expression,
          isTainted: false,
        })

        for (const depId of deps) ctx.link(txt.id, depId, 'reads')
        ctx.appendNode(parentId, txt.id)
      }

      i++

      continue
    }

    // 3. Фрагмент <>...</>
    if (types.isJSXFragment(child)) {
      lowerJsxChildren(child.children, parentId, scope, ctx)

      i++

      continue
    }

    // 4. JSX-элементы и компиляторные директивы
    if (types.isJSXElement(child)) {
      const tag = getTagName(child)

      // 4.1. Цепочка <if cond={...}> / <elif cond={...}> / <else>
      if (tag === 'if') {
        const conditionsAst: types.Expression[] = []
        const branchBodies: Array<readonly types.JSXElement['children'][number][]> = []
        const allDeps = new Set<GraphNodeId>()
        let hasElse = false

        const extractCond = (el: types.JSXElement): types.Expression => {
          const attr = el.openingElement.attributes.find(
            (a): a is types.JSXAttribute => types.isJSXAttribute(a) && types.isJSXIdentifier(a.name, { name: 'cond' })
          )
          const expr = attr ? getAttrExpr(attr) : null
          if (!expr) throw new Error(`<${getTagName(el)}> requires a "cond" expression attribute`)
          collectDepsFromAst(expr, scope).forEach((d) => allDeps.add(d))
          return expr
        }

        conditionsAst.push(extractCond(child))
        branchBodies.push(child.children)
        let cursor = i + 1

        while (cursor < children.length) {
          const next = children[cursor]
          if (types.isJSXText(next) && next.value.trim() === '') {
            cursor++
            continue
          }
          if (types.isJSXElement(next)) {
            const nextTag = getTagName(next)
            if (nextTag === 'elif') {
              conditionsAst.push(extractCond(next))
              branchBodies.push(next.children)
              cursor++
              continue
            }
            if (nextTag === 'else') {
              hasElse = true
              branchBodies.push(next.children)
              cursor++
              break
            }
          }
          break
        }

        const ifNode = ctx.add<string, HirIfProps>('HIR', 'hir.If', {
          conditionsAst,
          hasElse,
          isTainted: false,
        })
        for (const depId of allDeps) ctx.link(ifNode.id, depId, 'reads')
        ctx.appendNode(parentId, ifNode.id)

        for (const bodyChildren of branchBodies) {
          const branchScope = ctx.add<string, HirScopeProps>('HIR', 'hir.Scope', { scopeKind: 'branch' })
          ctx.link(ifNode.id, branchScope.id, 'branch')
          lowerJsxChildren(bodyChildren, branchScope.id, scope.child(), ctx)
        }

        i = cursor
        continue
      }

      // 4.2. Цикл <for each={list} as={item} index={idx} key={k}>
      if (tag === 'for') {
        const findAttr = (name: string): types.Expression | null => {
          const a = child.openingElement.attributes.find(
            (attr): attr is types.JSXAttribute => types.isJSXAttribute(attr) && types.isJSXIdentifier(attr.name, { name })
          )
          return a ? getAttrExpr(a) : null
        }

        const iterableAst = findAttr('each')
        const asExpr = findAttr('as')
        if (!iterableAst || !asExpr || !types.isIdentifier(asExpr)) {
          throw new Error('<for> requires "each={expr}" and "as={identifier}"')
        }

        const loopScope = scope.child()
        const itemSymbolId = loopScope.declare(asExpr.name, { kind: 'loop_var', isTainted: true })

        const idxExpr = findAttr('index')
        const indexSymbolId =
          idxExpr && types.isIdentifier(idxExpr)
            ? loopScope.declare(idxExpr.name, { kind: 'loop_var', isTainted: true })
            : undefined

        const keyAst = findAttr('key') ?? undefined
        const deps = collectDepsFromAst(iterableAst, scope)

        const forNode = ctx.add<string, HirForProps>('HIR', 'hir.For', {
          iterableAst,
          itemSymbolId,
          indexSymbolId,
          keyAst,
          isTainted: false,
        })
        for (const depId of deps) ctx.link(forNode.id, depId, 'reads')
        ctx.appendNode(parentId, forNode.id)

        const bodyScope = ctx.add<string, HirScopeProps>('HIR', 'hir.Scope', { scopeKind: 'loop' })
        ctx.appendNode(forNode.id, bodyScope.id)
        lowerJsxChildren(child.children, bodyScope.id, loopScope, ctx)

        i++
        continue
      }

      // 4.3. Динамическая точка вставки <mount node={expr} />
      if (tag === 'mount') {
        const attr = child.openingElement.attributes.find(
          (a): a is types.JSXAttribute => types.isJSXAttribute(a) && types.isJSXIdentifier(a.name, { name: 'node' })
        )
        const targetAst = attr ? getAttrExpr(attr) : null
        if (!targetAst) throw new Error('<mount> requires "node={expr}"')

        const deps = collectDepsFromAst(targetAst, scope)
        const mountNode = ctx.add<string, HirMountProps>('HIR', 'hir.Mount', {
          targetAst,
          isTainted: false,
        })
        for (const depId of deps) ctx.link(mountNode.id, depId, 'reads')
        ctx.appendNode(parentId, mountNode.id)
        i++
        continue
      }

      // 4.4. Смена таргета <target name="canvas">...</target>
      if (tag === 'target') {
        const attr = child.openingElement.attributes.find(
          (a): a is types.JSXAttribute => types.isJSXAttribute(a) && types.isJSXIdentifier(a.name, { name: 'name' })
        )
        const expr = attr ? getAttrExpr(attr) : null
        const backend = expr && types.isStringLiteral(expr) ? expr.value : 'dom'

        const targetNode = ctx.add<string, HirTargetProps>('HIR', 'hir.Target', { backend })
        ctx.appendNode(parentId, targetNode.id)
        lowerJsxChildren(child.children, targetNode.id, scope, ctx)
        i++
        continue
      }

      // 4.5. Вызов пользовательского компонента (<MyComp a={1}>...</MyComp>)
      if (tag[0] >= 'A' && tag[0] <= 'Z') {
        const calleeSymId = scope.resolve(tag)
        const argsAst: types.Expression[] = []
        const argDeps: GraphNodeId[][] = []

        for (const attr of child.openingElement.attributes) {
          if (!types.isJSXAttribute(attr)) continue
          const expr = getAttrExpr(attr) ?? types.booleanLiteral(true)
          argsAst.push(expr)
          argDeps.push(collectDepsFromAst(expr, scope))
        }

        const callNode = ctx.add<string, HirComponentCallProps & { argDeps: GraphNodeId[][] }>(
          'HIR',
          'hir.ComponentCall',
          { argsAst, argDeps }
        )
        ctx.link(callNode.id, calleeSymId, 'binds_to')
        ctx.appendNode(parentId, callNode.id)
        lowerJsxChildren(child.children, callNode.id, scope, ctx)
        i++
        continue
      }

      // 4.6. Обычный DOM/SVG элемент (<div class={cls}>...</div>)
      const attributes: HirAttribute[] = []
      const allElDeps = new Set<GraphNodeId>()

      for (const attr of child.openingElement.attributes) {
        if (!types.isJSXAttribute(attr)) continue

        const attrName = types.isJSXIdentifier(attr.name)
          ? attr.name.name
          : `${attr.name.namespace.name}:${attr.name.name.name}`

        const valueAst = getAttrExpr(attr)
        const deps = valueAst ? collectDepsFromAst(valueAst, scope) : []

        deps.forEach((d) => allElDeps.add(d))

        attributes.push({ name: attrName, valueAst, deps, isTainted: false })
      }

      const elNode = ctx.add<string, HirElementProps>('HIR', 'hir.Element', {
        tag,
        attributes,
        hasStructuralDynamics: false,
      })

      for (const depId of allElDeps) ctx.link(elNode.id, depId, 'reads')

      ctx.appendNode(parentId, elNode.id)

      lowerJsxChildren(child.children, elNode.id, scope, ctx)

      i++
    }
  }
}

export function createBuildHirStage(): { pass: RuleSet; spec: Specification } {
  const scopesByModule = new Map<GraphNodeId, GraphLexicalScope>()
  const exportedSymbols = new Map<GraphNodeId, Map<string, GraphNodeId>>()
  let rawJsOrder = 0

  const hoistedModules = new Set<GraphNodeId>()
  const boundModules = new Set<GraphNodeId>()

  // Правило 1: Hoisting верхнеуровневых символов каждого модуля
  const HoistModuleSymbolsRule = new Rule<'hir.Module'>({
    name: 'HoistModuleSymbols',
    description: 'Регистрирует верхнеуровневые символы модуля и связывает их с экспортами',
    targetKind: 'hir.Module',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => !hoistedModules.has(node.id),
    apply: (node, ctx) => {
      hoistedModules.add(node.id)
      const mod = node.props as HirModuleProps
      const scope = new GraphLexicalScope(ctx)
      const exportsMap = new Map<string, GraphNodeId>()
      scopesByModule.set(node.id, scope)
      exportedSymbols.set(node.id, exportsMap)

      const registerDecl = (stmt: types.Statement): void => {
        if (types.isFunctionDeclaration(stmt) && stmt.id) {
          const symId = scope.declare(stmt.id.name, { kind: 'function', isTainted: false })
          exportsMap.set(stmt.id.name, symId)
        } else if (types.isVariableDeclaration(stmt)) {
          for (const d of stmt.declarations) {
            if (types.isIdentifier(d.id)) {
              const isFn = d.init && (types.isArrowFunctionExpression(d.init) || types.isFunctionExpression(d.init))
              const symId = scope.declare(d.id.name, {
                kind: isFn ? 'function' : 'binding',
                isTainted: false,
                initAst: d.init ?? undefined,
              })
              exportsMap.set(d.id.name, symId)
            }
          }
        }
      }

      for (const stmt of mod.ast!.program.body) {
        registerDecl(stmt)
        if (types.isExportNamedDeclaration(stmt) && stmt.declaration) registerDecl(stmt.declaration)
        if (types.isExportDefaultDeclaration(stmt)) {
          const d = stmt.declaration
          const name = (types.isFunctionDeclaration(d) || types.isClassDeclaration(d)) && d.id ? d.id.name : 'default'
          const symId = scope.declare(name, { kind: 'function', isTainted: false })
          exportsMap.set('default', symId)
        }
      }
    },
  })

  // Правило 2: Связывание импортов с уже зарегистрированными экспортами других модулей
  const BindModuleImportsRule = new Rule<'hir.Module'>({
    name: 'BindModuleImports',
    description: 'Привязывает импорты модуля к экспортированным символам целевых модулей',
    targetKind: 'hir.Module',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => hoistedModules.has(node.id) && !boundModules.has(node.id),
    apply: (node, ctx) => {
      boundModules.add(node.id)
      const scope = scopesByModule.get(node.id)!

      for (const childId of ctx.getChildrenOf(node.id)) {
        const child = ctx.get(childId)
        if (child?.kind === 'hir.Import') {
          const imp = child.props as HirImportProps
          if (imp.status === 'external') {
            scope.declare(imp.localName, { kind: 'external', isTainted: false })
          } else if (imp.status === 'internal') {
            const targetModId = ctx.getTargetsOf(child.id, 'binds_to')[0]
            const targetSymId = exportedSymbols.get(targetModId)?.get(imp.importedName)
            if (targetSymId !== undefined) scope.bind(imp.localName, targetSymId)
          }
        }
      }
    },
  })

  // Правило 2: Разбор тел компонентов, $define, $(...) и верхнеуровневого JS
  const LowerModuleAstRule = new Rule<'hir.Module'>({
    name: 'LowerModuleAstToHir',
    description: 'Транслирует AST модуля в узлы HIR-графа и удаляет отработавший hir.Module',
    targetKind: 'hir.Module',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => boundModules.has(node.id),
    apply: (node, ctx) => {
      const mod = node.props as HirModuleProps
      const modScope = scopesByModule.get(node.id)!
      const rootCtxSymId = modScope.declare('$root', { kind: 'root_ctx', isTainted: false })

      for (const stmt of mod.ast!.program.body) {
        if (types.isImportDeclaration(stmt) || types.isExportAllDeclaration(stmt) || stmt.type.startsWith('TS')) {
          continue
        }

        const inner =
          types.isExportNamedDeclaration(stmt) && stmt.declaration
            ? stmt.declaration
            : types.isExportDefaultDeclaration(stmt) && types.isStatement(stmt.declaration)
              ? stmt.declaration
              : stmt
        // 1. Объявление реактивной переменной: $define($root | $self, x, init)
        if (
          types.isExpressionStatement(inner) &&
          types.isCallExpression(inner.expression) &&
          types.isIdentifier(inner.expression.callee, { name: '$define' })
        ) {
          const [ctxArg, nameArg, initArg] = inner.expression.arguments

          if (types.isIdentifier(nameArg) && types.isExpression(initArg)) {
            const symId = modScope.declare(nameArg.name, {
              kind: 'reactive_var',
              isTainted: true,
              initAst: initArg,
            })

            const targetCtxId = types.isIdentifier(ctxArg, { name: '$root' }) ? rootCtxSymId : modScope.resolve('$self')

            ctx.link(symId, targetCtxId, 'binds_to')

            for (const depId of collectDepsFromAst(initArg, modScope)) {
              ctx.link(symId, depId, 'reads')
            }
          }
          continue
        }
        // 2. Глобальный реактивный корень $()
        if (
          types.isExpressionStatement(inner) &&
          types.isCallExpression(inner.expression) &&
          types.isIdentifier(inner.expression.callee, { name: '$' })
        ) {
          const jsxArg = inner.expression.arguments[0]

          if (types.isJSXElement(jsxArg) || types.isJSXFragment(jsxArg)) {
            const globalScope = ctx.add<string, HirScopeProps & { contextSymbolId: GraphNodeId }>('HIR', 'hir.Scope', {
              scopeKind: 'global',
              contextSymbolId: rootCtxSymId,
            })

            lowerJsxChildren([jsxArg], globalScope.id, modScope, ctx)
          }

          continue
        }
        // 3. Компонент (функция, возвращающая JSX)
        if (types.isFunctionDeclaration(inner) && inner.id) {
          let jsxReturn: types.JSXElement | types.JSXFragment | null = null
          const selfDefines: Array<{ name: string; initArg: types.Expression }> = []

          for (const s of inner.body.body) {
            if (
              types.isExpressionStatement(s) &&
              types.isCallExpression(s.expression) &&
              types.isIdentifier(s.expression.callee, { name: '$define' })
            ) {
              const [, nameArg, initArg] = s.expression.arguments

              if (types.isIdentifier(nameArg) && types.isExpression(initArg)) {
                selfDefines.push({ name: nameArg.name, initArg })
              }

              continue
            }

            if (types.isReturnStatement(s) && s.argument && (types.isJSXElement(s.argument) || types.isJSXFragment(s.argument))) {
              jsxReturn = s.argument
            }
          }

          if (jsxReturn) {
            const fnSymId = modScope.resolve(inner.id.name)
            const fnScope = modScope.child()
            const selfCtxId = fnScope.declare('$self', { kind: 'self_ctx', isTainted: false })
            const params: GraphNodeId[] = []

            for (const p of inner.params) {
              if (types.isIdentifier(p)) {
                params.push(fnScope.declare(p.name, { kind: 'param', isTainted: true }))
              }
            }

            const bodyScope = ctx.add<string, HirScopeProps & { params: GraphNodeId[] }>('HIR', 'hir.Scope', {
              scopeKind: 'component',
              params,
            })

            for (const def of selfDefines) {
              const symId = fnScope.declare(def.name, {
                kind: 'reactive_var',
                isTainted: true,
                initAst: def.initArg,
              })

              ctx.link(symId, selfCtxId, 'binds_to')

              ctx.appendNode(bodyScope.id, symId)

              for (const depId of collectDepsFromAst(def.initArg, fnScope)) {
                ctx.link(symId, depId, 'reads')
              }
            }

            ctx.patch<HirSymbolProps & { bodyScopeId: GraphNodeId }>(fnSymId, {
              isComponent: true,
              bodyScopeId: bodyScope.id,
            })

            lowerJsxChildren([jsxReturn], bodyScope.id, fnScope, ctx)

            continue
          }
        }

        // 4. Остальной верхнеуровневый JS сохраняем в hir.RawJs
        if (types.isStatement(inner)) {
          ctx.add<string, HirRawJsProps>('HIR', 'hir.RawJs', {
            code: generate(inner).code,
            order: rawJsOrder++,
          })
        }
      }

      // Удаляем отработавший hir.Module и его декларации импортов/экспортов
      for (const childId of [...ctx.getChildrenOf(node.id)]) {
        const child = ctx.get(childId)

        if (child?.kind === 'hir.Import' && (child.props as HirImportProps).status === 'external') {
          continue
        }

        ctx.remove(childId)
      }

      ctx.remove(node.id)
    },
  })

  const pass = new RuleSet({
    name: 'BuildHirPass',
    strategy: 'once',
    maximumIterations: 1,
    rules: [HoistModuleSymbolsRule, BindModuleImportsRule, LowerModuleAstRule],
  })

  const spec = new Specification({
    name: 'RawHirValidSpec',
    level: 'HIR',
    graphInvariants: [
      (graph) => {
        const unparsed = Array.from(graph.getNodesByKind('hir.Module'))
        return unparsed.length > 0 ? `Unlowered hir.Module nodes remained: ${unparsed.length}` : null
      },
    ],
    nodeInvariants: [],
  })

  return { pass, spec }
}