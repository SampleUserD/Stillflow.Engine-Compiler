import { parse } from '@babel/parser'
import { type types } from '@babel/core'
import { GraphNodeId, GraphView } from '@/core/graph'
import { Invariant } from '@/core/invariant'
import { Rule } from '@/core/rule'
import { RuleSet } from '@/core/rule-set'
import { Specification } from '@/core/specification'
import { HirExportNode, HirExportProps, HirImportNode, HirImportProps, HirModuleNode, HirModuleProps } from './types'

export type ResolveResult =
  | { readonly kind: 'internal'; readonly path: string }
  | { readonly kind: 'external'; readonly specifier: string }

export interface ModuleResolverEnv {
  readonly readFile: (filePath: string) => string | Promise<string>
  readonly resolve: (specifier: string, importer: string) => ResolveResult | Promise<ResolveResult>
}

// Хелпер для поиска или создания узла модуля по пути (идемпотентность для циклических импортов)
function findModuleByPath(graph: GraphView, path: string): HirModuleNode | undefined {
  for (const node of graph.getNodesByKind('hir.Module')) {
    const mod = node as HirModuleNode

    if (mod.props.path === path) {
      return mod
    }
  }

  return undefined
}

function getModuleExportName(node: types.Identifier | types.StringLiteral): string {
  return node.type === 'Identifier' ? node.name : node.value
}

function getLocalImportName(
  specifier: types.ImportSpecifier | types.ImportDefaultSpecifier | types.ImportNamespaceSpecifier,
  filePath: string
): string {
  if (specifier.type === 'ImportNamespaceSpecifier') {
    throw new Error(`[${filePath}] Namespace imports ("import * as ${specifier.local.name}") are not supported`)
  }

  if (specifier.local.type !== 'Identifier') {
    throw new Error(`[${filePath}] Expected Identifier for import specifier, got ${specifier.local.type}`)
  }

  return specifier.local.name
}

/** Извлекает декларации импортов и экспортов из program.body в плоские пропсы для HIR-узлов */
export function extractDeclarations(
  program: types.Program,
  filePath: string
): { imports: HirImportProps[]; exports: HirExportProps[] } {
  const imports: HirImportProps[] = []
  const exports: HirExportProps[] = []

  for (const stmt of program.body) {
    // 1. Импорты
    if (stmt.type === 'ImportDeclaration') {
      const source = stmt.source.value

      for (const spec of stmt.specifiers) {
        const localName = getLocalImportName(spec, filePath)

        if (spec.type === 'ImportDefaultSpecifier') {
          imports.push({ source, importedName: 'default', localName, status: 'unresolved', hops: 0 })
        } else if (spec.type === 'ImportSpecifier') {
          const importedName = getModuleExportName(spec.imported)
          imports.push({ source, importedName, localName, status: 'unresolved', hops: 0 })
        }
      }
      continue
    }

    // 2. export * from './...'
    if (stmt.type === 'ExportAllDeclaration') {
      exports.push({ kind: 'star-reexport', source: stmt.source.value })
      continue
    }

    // 3. export default ...
    if (stmt.type === 'ExportDefaultDeclaration') {
      const decl = stmt.declaration
      const localName =
        (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id
          ? decl.id.name
          : 'default'

      exports.push({ kind: 'export', localName, exportedName: 'default' })
      continue
    }

    // 4. export const / function / { a, b as c } / { a } from './...'
    if (stmt.type === 'ExportNamedDeclaration') {
      const entries: Array<{ localName: string; exportedName: string }> = []

      if (stmt.declaration) {
        const decl = stmt.declaration
        if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
          if (decl.id) {
            entries.push({ localName: decl.id.name, exportedName: decl.id.name })
          }
        } else if (decl.type === 'VariableDeclaration') {
          for (const declarator of decl.declarations) {
            if (declarator.id.type !== 'Identifier') {
              throw new Error(`[${filePath}] Destructuring in export declaration is not supported yet`)
            }
            entries.push({ localName: declarator.id.name, exportedName: declarator.id.name })
          }
        }
      }

      for (const spec of stmt.specifiers) {
        if (spec.type !== 'ExportSpecifier' || spec.local.type !== 'Identifier') {
          throw new Error(`[${filePath}] Unsupported export specifier: ${spec.type}`)
        }
        entries.push({
          localName: spec.local.name,
          exportedName: getModuleExportName(spec.exported),
        })
      }

      const source = stmt.source?.value
      for (const { localName, exportedName } of entries) {
        if (source !== undefined) {
          exports.push({ kind: 'reexport', source, localName, exportedName })
        } else {
          exports.push({ kind: 'export', localName, exportedName })
        }
      }
    }
  }

  return { imports, exports }
}

/**
 * Проверяет, является ли `exportedName` в модуле `moduleId` транзитным реэкспортом.
 * Возвращает следующий модуль и имя символа для шага редукции в CollapseBarrelRule.
 */
export function findForwardingStep(
  moduleId: GraphNodeId,
  exportedName: string,
  graph: GraphView
): { nextModuleId: GraphNodeId; nextName: string } | null {
  const children = graph.getChildrenOf(moduleId).map((id) => graph.get(id))

  const modImports: HirImportNode[] = []
  const modExports: HirExportNode[] = []

  for (const child of children) {
    if (child?.kind === 'hir.Import') modImports.push(child as HirImportNode)
    else if (child?.kind === 'hir.Export') modExports.push(child as HirExportNode)
  }

  for (const exp of modExports) {
    // Случай 1: Прямой реэкспорт `export { a as b } from './mod'`
    if (exp.props.kind === 'reexport' && exp.props.exportedName === exportedName) {
      const targetModId = graph.getTargetsOf(exp.id, 'binds_to')[0]
      if (!targetModId) return null // Ждём, пока ResolveReexportSourceRule разрешит этот экспорт
      return { nextModuleId: targetModId, nextName: exp.props.localName! }
    }

    // Случай 2: Локальный реэкспорт `import { a } from './mod'; export { a as b }`
    if (exp.props.kind === 'export' && exp.props.exportedName === exportedName) {
      const matchingImport = modImports.find((imp) => imp.props.localName === exp.props.localName)
      if (!matchingImport) {
        return null // Это настоящий локальный экспорт — цепочка реэкспортов завершена!
      }
      if (matchingImport.props.status !== 'internal') {
        return null // Ждём резолва этого импорта (или он external)
      }
      const targetModId = graph.getTargetsOf(matchingImport.id, 'binds_to')[0]
      return { nextModuleId: targetModId, nextName: matchingImport.props.importedName }
    }
  }

  // Случай 3: `export * from './mod'` (default не реэкспортируется по спецификации ES)
  if (exportedName !== 'default') {
    for (const exp of modExports) {
      if (exp.props.kind !== 'star-reexport') continue

      const targetModId = graph.getTargetsOf(exp.id, 'binds_to')[0]
      if (!targetModId) continue

      const targetMod = graph.get(targetModId) as HirModuleNode
      if (targetMod.props.status !== 'parsed') continue

      // Проверяем, есть ли в целевом модуле этот экспорт (или свой star-reexport)
      if (modulePotentiallyExports(targetModId, exportedName, graph)) {
        return { nextModuleId: targetModId, nextName: exportedName }
      }
    }
  }

  return null
}

function modulePotentiallyExports(moduleId: GraphNodeId, name: string, graph: GraphView, visited = new Set<GraphNodeId>()): boolean {
  if (visited.has(moduleId)) return false
  visited.add(moduleId)

  for (const childId of graph.getChildrenOf(moduleId)) {
    const child = graph.get(childId)

    if (child?.kind !== 'hir.Export') {
      continue
    }

    const exp = child as HirExportNode

    if ((exp.props.kind === 'export' || exp.props.kind === 'reexport') && exp.props.exportedName === name) {
      return true
    }

    if (exp.props.kind === 'star-reexport') {
      const nextModId = graph.getTargetsOf(exp.id, 'binds_to')[0]

      if (nextModId && modulePotentiallyExports(nextModId, name, graph, visited)) {
        return true
      }
    }
  }

  return false
}

export function createModuleResolutionStage(env: ModuleResolverEnv): { pass: RuleSet; spec: Specification } {
  // --- ИНВАРИАНТЫ ---
  const ModuleIsParsed = new Invariant<'hir.Module'>(
    'ModuleIsParsed',
    'Модуль должен быть прочитан и распарсен в AST',
    (node) => (node as HirModuleNode).props.status === 'parsed' && (node as HirModuleNode).props.ast !== undefined
  )

  const ImportIsResolved = new Invariant<'hir.Import'>(
    'ImportIsResolved',
    'Импорт должен быть разрешён (external или internal с живой ссылкой на модуль)',
    (node, graph) => {
      const imp = node as HirImportNode

      if (imp.props.status === 'external') {
        return true
      }

      if (imp.props.status === 'internal') {
        return graph.getTargetsOf(imp.id, 'binds_to').length === 1
      }

      return false
    }
  )

  // --- ПРАВИЛО 1: Парсинг файла и извлечение деклараций ---
  const ParseModuleRule = new Rule<'hir.Module'>({
    name: 'ParseModule',
    description: 'Читает файл модуля, парсит AST и создаёт дочерние узлы hir.Import и hir.Export',
    targetKind: 'hir.Module',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => (node as HirModuleNode).props.status === 'pending',
    apply: async (node, ctx) => {
      const mod = node as HirModuleNode
      const code = await env.readFile(mod.props.path)
      const ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'] })

      const { imports, exports } = extractDeclarations(ast.program, mod.props.path)

      for (const imp of imports) {
        const impNode = ctx.add('HIR', 'hir.Import', imp)
        ctx.appendNode(mod.id, impNode.id)
      }

      for (const exp of exports) {
        const expNode = ctx.add('HIR', 'hir.Export', exp)
        ctx.appendNode(mod.id, expNode.id)
      }

      ctx.patch<HirModuleProps>(mod.id, { status: 'parsed', ast })
    },
  })

  // --- ПРАВИЛО 2: Резолв путей импортов и реэкспортов через Vite ---
  const ResolveImportsRule = new Rule<'hir.Import'>({
    name: 'ResolveImportTarget',
    description: 'Разрешает путь импорта через резолвер и связывает с целевым hir.Module',
    targetKind: 'hir.Import',
    inputInvariants: [],
    outputInvariants: [],
    when: (node) => (node as HirImportNode).props.status === 'unresolved',
    apply: async (node, ctx) => {
      const imp = node as HirImportNode
      const parentId = ctx.getParentOf(imp.id)!
      const parentMod = ctx.get(parentId) as HirModuleNode

      const target = await env.resolve(imp.props.source, parentMod.props.path)

      if (target.kind === 'external') {
        ctx.patch<HirImportProps>(imp.id, { status: 'external', specifier: target.specifier })
        return
      }

      let targetMod = findModuleByPath(ctx, target.path)

      if (!targetMod) {
        targetMod = ctx.add('HIR', 'hir.Module', {
          path: target.path,
          isEntry: false,
          status: 'pending',
        })
      }

      ctx.link(imp.id, targetMod.id, 'binds_to')
      ctx.patch<HirImportProps>(imp.id, { status: 'internal' })
    },
  })

  // --- ПРАВИЛО 3: Резолв путей в реэкспортах (export ... from './...') ---
  // Создаём скрытые служебные узлы или сразу резолвим источник реэкспорта в модуль
  const ResolveReexportSourceRule = new Rule<'hir.Export'>({
    name: 'ResolveReexportSource',
    description: 'Связывает узел реэкспорта с целевым модулем-источником',
    targetKind: 'hir.Export',
    inputInvariants: [],
    outputInvariants: [],
    when: (node, ctx) => {
      const exp = node as HirExportNode
      return (exp.props.kind === 'reexport' || exp.props.kind === 'star-reexport') && ctx.getTargetsOf(exp.id, 'binds_to').length === 0
    },
    apply: async (node, ctx) => {
      const exp = node as HirExportNode
      const parentMod = ctx.get(ctx.getParentOf(exp.id)!) as HirModuleNode
      const target = await env.resolve(exp.props.source!, parentMod.props.path)

      if (target.kind === 'external') {
        // Для внешнего реэкспорта помечаем специальной связью или игнорируем
        return
      }

      let targetMod = findModuleByPath(ctx, target.path)

      if (!targetMod) {
        targetMod = ctx.add('HIR', 'hir.Module', {
          path: target.path,
          isEntry: false,
          status: 'pending',
        })
      }

      ctx.link(exp.id, targetMod.id, 'binds_to')
    },
  })

  // --- ПРАВИЛО 4: Схлопывание баррелей и цепочек реэкспортов (шаг за шагом в fixpoint) ---
  const CollapseBarrelRule = new Rule<'hir.Import'>({
    name: 'CollapseBarrelReexport',
    description: 'Если целевой модуль лишь реэкспортирует символ, перекидывает связь на следующий модуль в цепочке',
    targetKind: 'hir.Import',
    inputInvariants: [ImportIsResolved],
    outputInvariants: [],
    when: (node, ctx) => {
      const imp = node as HirImportNode
      if (imp.props.status !== 'internal') return false

      const targetModId = ctx.getTargetsOf(imp.id, 'binds_to')[0]
      const targetMod = ctx.get(targetModId) as HirModuleNode
      // Ждём, пока целевой модуль распарсится
      if (targetMod.props.status !== 'parsed') return false

      return findForwardingStep(targetModId, imp.props.importedName, ctx) !== null
    },
    apply: (node, ctx) => {
      const imp = node as HirImportNode

      if (imp.props.hops > 50) {
        throw new Error(`Circular re-export detected for "${imp.props.importedName}"`)
      }

      const currentTargetId = ctx.getTargetsOf(imp.id, 'binds_to')[0]
      const step = findForwardingStep(currentTargetId, imp.props.importedName, ctx)!

      ctx.unlink(imp.id, currentTargetId, 'binds_to')
      ctx.link(imp.id, step.nextModuleId, 'binds_to')
      ctx.patch<HirImportProps>(imp.id, {
        importedName: step.nextName,
        hops: imp.props.hops + 1,
      })
    },
  })

  const pass = new RuleSet({
    name: 'ModuleResolutionPass',
    strategy: 'fixpoint',
    maximumIterations: 200,
    rules: [ParseModuleRule, ResolveImportsRule, ResolveReexportSourceRule, CollapseBarrelRule],
  })

  const spec = new Specification({
    name: 'ModuleGraphValidSpec',
    level: 'HIR',
    graphInvariants: [
      // Проверяем, что каждый внутренний импорт в итоге упёрся в реальный локальный export
      (graph) => {
        for (const node of graph.getNodesByKind('hir.Import')) {
          const imp = node as HirImportNode
          if (imp.props.status !== 'internal') continue

          const targetModId = graph.getTargetsOf(imp.id, 'binds_to')[0]
          const hasLocalExport = graph
            .getChildrenOf(targetModId)
            .map((id) => graph.get(id))
            .some(
              (child) =>
                child?.kind === 'hir.Export' &&
                (child as HirExportNode).props.kind === 'export' &&
                (child as HirExportNode).props.exportedName === imp.props.importedName
            )

          if (!hasLocalExport) {
            const mod = graph.get(targetModId) as HirModuleNode
            return `Symbol "${imp.props.importedName}" imported by #${imp.id} was not found in ${mod.props.path}`
          }
        }
        return null
      },
    ],
    nodeInvariants: [
      new Invariant('AllModulesParsedAndImportsResolved', 'Все модули распарсены, а импорты разрешены', (node, graph) => {
        if (node.kind === 'hir.Module') return ModuleIsParsed.test(node as HirModuleNode, graph)
        if (node.kind === 'hir.Import') return ImportIsResolved.test(node as HirImportNode, graph)
        return true
      }),
    ],
  })

  return { pass, spec }
}
