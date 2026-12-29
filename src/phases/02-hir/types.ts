import { type types } from '@babel/core'
import { type GraphNodeId } from '@/core/graph'

// 1. Символ / Переменная (реактивная через $define или обычная JS-переменная/параметр)
export interface HirSymbolProps {
  readonly name: string
  readonly kind: 'root_ctx' | 'local_ctx' | 'reactive_var' | 'binding' | 'param' | 'function' | 'external' | 'self_ctx' | 'loop_var'
  readonly isTainted: boolean          // true изначально для reactive_var ($define) и param
  readonly initAst?: types.Expression  // Сырой Babel AST инициализатора
  readonly isComponent?: boolean
}

// 2. Скоуп ($root, локальный $(...), компонент, ветка <if>, тело <for>)
export interface HirScopeProps {
  readonly scopeKind: 'global' | 'local' | 'component' | 'branch' | 'loop'
  readonly targetBackend?: string // Заполняется тегом <target backend="canvas"> (по умолчанию 'dom')
}

// 3. DOM / Target Элемент (<div class={cls}>)
export interface HirAttribute {
  readonly name: string
  readonly valueAst: types.Expression | null
  readonly deps: readonly GraphNodeId[] // Символы, которые читает конкретно этот атрибут
  readonly isTainted: boolean
}

export interface HirElementProps {
  readonly tag: string
  readonly attributes: readonly HirAttribute[]
  readonly hasStructuralDynamics: boolean // Синтезируется снизу вверх от <if>/<for>/<mount>/<target>
}

// 4. Текстовый узел (статический текст или {expr})
export interface HirTextProps {
  readonly exprAst: types.Expression
  readonly isTainted: boolean
}

// 5. Условный блок <if> / <elif> / <else>
export interface HirIfProps {
  readonly conditionsAst: readonly types.Expression[]
  readonly hasElse: boolean
  readonly isTainted: boolean
  // Ветки привязаны через ребро 'branch' в строгом порядке
}

// 6. Цикл <for each={list} as={item} key={...}>
export interface HirForProps {
  readonly iterableAst: types.Expression
  readonly itemSymbolId: GraphNodeId
  readonly indexSymbolId?: GraphNodeId
  readonly keyAst?: types.Expression
  readonly isTainted: boolean
}

// 7. Динамическая точка монтирования <mount node={expr} />
export interface HirMountProps {
  readonly targetAst: types.Expression
  readonly isTainted: boolean
}

// 8. Вызов компонента <MyComp a={1} />
export interface HirComponentCallProps {
  readonly argsAst: readonly types.Expression[]
  // Вызываемый символ привязан через 'binds_to', дочерний JSX — через 'child'
}

// 9. Смена рендер-таргета <target name="canvas">...</target>
export interface HirTargetProps {
  readonly backend: string
}

// 10. Верхнеуровневый JS-блок или внешние импорты модуля
export interface HirRawJsProps {
  readonly code: string
  readonly order: number // Порядок вывода в сгенерированном JS-файле
}

export type HirNodeMap = {
  'hir.Symbol': HirSymbolProps
  'hir.Scope': HirScopeProps
  'hir.Element': HirElementProps
  'hir.Text': HirTextProps
  'hir.If': HirIfProps
  'hir.For': HirForProps
  'hir.Mount': HirMountProps
  'hir.ComponentCall': HirComponentCallProps
  'hir.Target': HirTargetProps,
  'hir.RawJs': HirRawJsProps
}
