export type GraphNodeId = number & { readonly brand: 'GraphNodeId' }

export type IRLevel = 'HIR' | 'MIR' | 'LIR'
export type EdgeKind =
  | 'child'      // Иерархия DOM/JSX (родитель -> дети в строгом порядке)
  | 'branch'     // Ветки управления: hir.If -> [consequentScope, alternateScope]
  | 'reads'      // Зависимость: узел (Text, Element, Patch, If) -> hir.Symbol (кто кого читает!)
  | 'writes'     // Мутация: hir.Patch -> hir.Symbol (кто кого меняет!)
  | 'binds_to'   // Ссылка: hir.ComponentCall -> hir.Symbol (какой компонент вызывается) или hir.Import -> hir.Symbol
  | 'captures'   // Замыкание: hir.Scope -> hir.Symbol (захваченные переменные для Lambda Lifting)
  | 'mount_op'
  | 'patch_op'   // lir.SubProgram -> lir.PatchOp | lir.GuardDirty
  | 'unmount_op' // lir.SubProgram -> lir.UnmountOp

export interface GraphNode<T extends string = string, P = Record<string, any>> {
  readonly id: GraphNodeId
  readonly level: IRLevel
  readonly kind: T
  readonly props: P
}

export interface GraphView {
  get(id: GraphNodeId): GraphNode | undefined
  getNodesByLevel(level: IRLevel): Iterable<GraphNode>
  getNodesByKind<T extends string>(kind: T): Iterable<GraphNode<T>>

  // Навигация по ребрам
  getChildrenOf(id: GraphNodeId): readonly GraphNodeId[]
  getParentOf(id: GraphNodeId): GraphNodeId | undefined
  getTargetsOf(from: GraphNodeId, kind: EdgeKind): readonly GraphNodeId[]
  getSourcesOf(to: GraphNodeId, kind: EdgeKind): readonly GraphNodeId[] // Обратные Use-Def связи
}

export interface GraphMutator extends GraphView {
  add<T extends string, P extends Record<string, any>>(level: IRLevel, kind: T, props: P): GraphNode<T, P>
  patch<P>(id: GraphNodeId, props: Partial<P>): void
  remove(id: GraphNodeId): void // Автоматически удаляет все инцидентные ребра
  replace(oldId: GraphNodeId, newId: GraphNodeId): void // Переключает все входящие ребра на новый узел

  // Управление связями
  appendNode(parent: GraphNodeId, child: GraphNodeId): void
  insertBefore(parent: GraphNodeId, child: GraphNodeId, anchor: GraphNodeId): void

  link(from: GraphNodeId, to: GraphNodeId, kind: EdgeKind): void
  unlink(from: GraphNodeId, to: GraphNodeId, kind: EdgeKind): void
}

export type Graph = GraphMutator