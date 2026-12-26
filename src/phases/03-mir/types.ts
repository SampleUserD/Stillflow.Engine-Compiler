import { type types } from '@babel/core'
import { type GraphNodeId } from '@/core/graph'

export interface MirScopeProps {
  readonly scopeKind: 'global' | 'local' | 'component' | 'branch' | 'loop'
  readonly backend: string
  readonly contextSymbolId: GraphNodeId // Ссылка на $root или $self для проверки битовой маски
}

export interface MirStaticTemplateProps {
  readonly html: string // Готовая HTML-строка для <template>
  readonly backend: string
}

export interface MirDynamicElementProps {
  readonly tag: string
  readonly backend: string
}

export type SlotTargetKind = 'text' | 'attr' | 'prop' | 'event' | 'mount'

export interface MirSlotBindingProps {
  readonly targetKind: SlotTargetKind
  readonly name?: string              // Имя атрибута/свойства/события (для 'attr' | 'prop' | 'event')
  readonly exprAst: types.Expression  // Babel AST выражения
  readonly dirtyMask: number          // 0 = однократная инициализация при mount; > 0 = проверка (dirty & mask) в patch
  readonly domPath: readonly number[] // Путь childNodes[i] внутри ближайшего mir.StaticTemplate (пустой для DynamicElement)
}

export interface MirIfProps {
  readonly conditionsAst: readonly types.Expression[]
  readonly conditionMasks: readonly number[] // Битовая маска для каждого условия if / elif
  readonly hasElse: boolean
}

export interface MirRawJsProps {
  readonly code: string
}

export interface MirForProps {
  readonly iterableAst: types.Expression
  readonly dirtyMask: number
  readonly itemSymbolId: GraphNodeId
  readonly indexSymbolId?: GraphNodeId
  readonly keyAst?: types.Expression
}

export interface MirComponentCallProps {
  readonly argsAst: readonly types.Expression[]
  readonly argMasks: readonly number[]
}

export type MirNodeMap = {
  'mir.Scope': MirScopeProps
  'mir.StaticTemplate': MirStaticTemplateProps
  'mir.DynamicElement': MirDynamicElementProps
  'mir.SlotBinding': MirSlotBindingProps
  'mir.If': MirIfProps
  'mir.For': MirForProps,
  'mir.ComponentCall': MirComponentCallProps
}
