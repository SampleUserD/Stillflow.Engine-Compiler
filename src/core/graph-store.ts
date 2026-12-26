import { EdgeKind, Graph, GraphMutator, GraphNode, GraphNodeId, IRLevel } from "./graph"

export interface GraphDelta {
  readonly added: ReadonlySet<GraphNodeId>
  readonly updated: ReadonlySet<GraphNodeId>
  readonly removed: ReadonlySet<GraphNodeId>
}

export class GraphStore implements Graph {
  private nodes = new Map<GraphNodeId, GraphNode>()
  private byLevel = new Map<IRLevel, Set<GraphNodeId>>()
  private byKind = new Map<string, Set<GraphNodeId>>()

  // Структурная иерархия (упорядоченная)
  private childrenMap = new Map<GraphNodeId, GraphNodeId[]>()
  private parentMap = new Map<GraphNodeId, GraphNodeId>()

  // Семантические / Use-Def ребра: from -> kind -> Set<to> и обратно to -> kind -> Set<from>
  private outEdges = new Map<GraphNodeId, Map<EdgeKind, Set<GraphNodeId>>>()
  private inEdges = new Map<GraphNodeId, Map<EdgeKind, Set<GraphNodeId>>>()

  private nextId = 0

  /** Создает изолированную транзакцию для одного запуска Rule.apply */
  public beginTransaction(): GraphTransaction {
    return new GraphTransaction(this)
  }

  // --- GraphView ---

  public get(id: GraphNodeId): GraphNode | undefined {
    return this.nodes.get(id)
  }

  public *getNodesByLevel(level: IRLevel): Iterable<GraphNode> {
    const ids = this.byLevel.get(level)

    if (!ids) {
      return
    }

    for (const id of ids) {
      const node = this.nodes.get(id)

      if (node) {
        yield node
      }
    }
  }

  public *getNodesByKind<T extends string>(kind: T): Iterable<GraphNode<T>> {
    const ids = this.byKind.get(kind)

    if (!ids) {
      return
    }

    for (const id of ids) {
      const node = this.nodes.get(id) as GraphNode<T> | undefined

      if (node) {
        yield node
      }
    }
  }

  public getChildrenOf(id: GraphNodeId): readonly GraphNodeId[] {
    return this.childrenMap.get(id) ?? []
  }

  public getParentOf(id: GraphNodeId): GraphNodeId | undefined {
    return this.parentMap.get(id)
  }

  public getTargetsOf(from: GraphNodeId, kind: EdgeKind): readonly GraphNodeId[] {
    const set = this.outEdges.get(from)?.get(kind)

    return set ? Array.from(set) : []
  }

  public getSourcesOf(to: GraphNodeId, kind: EdgeKind): readonly GraphNodeId[] {
    const set = this.inEdges.get(to)?.get(kind)

    return set ? Array.from(set) : []
  }

  // --- GraphMutator ---

  public add<T extends string, P extends Record<string, any>>(level: IRLevel, kind: T, props: P): GraphNode<T, P> {
    const id = this.nextId++ as GraphNodeId
    const node: GraphNode<T, P> = { id, level, kind, props }

    this.nodes.set(id, node)
    this.getOrCreateSet(this.byLevel, level).add(id)
    this.getOrCreateSet(this.byKind, kind).add(id)

    return node
  }

  public patch<P>(id: GraphNodeId, props: Partial<P>): void {
    const current = this.nodes.get(id)

    if (!current) {
      throw new Error(`GraphStore.patch: node #${id} does not exist`)
    }

    this.nodes.set(id, {
      ...current,
      props: { ...current.props, ...props }
    })
  }

  public remove(id: GraphNodeId): void {
    const node = this.nodes.get(id)

    if (!node) {
      return
    }

    // 1. Отвязываем от родителя и детей
    const parentId = this.parentMap.get(id)

    if (parentId !== undefined) {
      const siblings = this.childrenMap.get(parentId)

      if (siblings) {
        const idx = siblings.indexOf(id)

        if (idx !== -1) {
          siblings.splice(idx, 1)
        }
      }

      this.parentMap.delete(id)
    }

    const children = this.childrenMap.get(id)

    if (children) {
      for (const childId of children) {
        if (this.parentMap.get(childId) === id) {
          this.parentMap.delete(childId)
        }
      }

      this.childrenMap.delete(id)
    }

    // 2. Зачищаем все входящие и исходящие ребра
    this.outEdges.get(id)?.forEach((targets, kind) => {
      targets.forEach(to => this.inEdges.get(to)?.get(kind)?.delete(id))
    })

    this.outEdges.delete(id)

    this.inEdges.get(id)?.forEach((sources, kind) => {
      sources.forEach(from => this.outEdges.get(from)?.get(kind)?.delete(id))
    })

    this.inEdges.delete(id)

    // 3. Удаляем из индексов
    this.byLevel.get(node.level)?.delete(id)
    this.byKind.get(node.kind)?.delete(id)
    this.nodes.delete(id)
  }

  public replace(oldId: GraphNodeId, newId: GraphNodeId): void {
    if (oldId === newId) {
      return
    }

    // 1. Перевешиваем место в дереве (вместо старого ребенка ставим нового)
    const parentId = this.parentMap.get(oldId)

    if (parentId !== undefined) {
      const siblings = this.childrenMap.get(parentId)

      if (siblings) {
        const idx = siblings.indexOf(oldId)

        if (idx !== -1) {
          siblings[idx] = newId
        }
      }

      this.parentMap.delete(oldId)
      this.parentMap.set(newId, parentId)
    }

    // 2. Переключаем все входящие Use-Def ребра (например, инструкция патча теперь смотрит на новый узел)
    const incoming = this.inEdges.get(oldId)

    if (incoming) {
      incoming.forEach((sources, kind) => {
        sources.forEach((from) => {
          this.unlink(from, oldId, kind)
          this.link(from, newId, kind)
        })
      })
    }

    this.remove(oldId)
  }

  public appendNode(parent: GraphNodeId, child: GraphNodeId): void {
    let list = this.childrenMap.get(parent)

    if (!list) {
      list = []
      this.childrenMap.set(parent, list)
    }

    list.push(child)
    this.parentMap.set(child, parent)
  }

  public insertBefore(parent: GraphNodeId, child: GraphNodeId, anchor: GraphNodeId): void {
    const list = this.childrenMap.get(parent)

    if (!list) {
      throw new Error(`Parent #${parent} has no children`)
    }

    const idx = list.indexOf(anchor)

    if (idx === -1) {
      throw new Error(`Anchor #${anchor} is not a child of #${parent}`)
    }

    list.splice(idx, 0, child)
    this.parentMap.set(child, parent)
  }

  public link(from: GraphNodeId, to: GraphNodeId, kind: EdgeKind): void {
    this.getOrCreateNestedSet(this.outEdges, from, kind).add(to)
    this.getOrCreateNestedSet(this.inEdges, to, kind).add(from)
  }

  public unlink(from: GraphNodeId, to: GraphNodeId, kind: EdgeKind): void {
    this.outEdges.get(from)?.get(kind)?.delete(to)
    this.inEdges.get(to)?.get(kind)?.delete(from)
  }

  private getOrCreateSet<K, V>(map: Map<K, Set<V>>, key: K): Set<V> {
    let set = map.get(key)

    if (!set) {
      set = new Set()
      map.set(key, set)
    }

    return set
  }

  private getOrCreateNestedSet(
    map: Map<GraphNodeId, Map<EdgeKind, Set<GraphNodeId>>>,
    id: GraphNodeId,
    kind: EdgeKind
  ): Set<GraphNodeId> {
    let inner = map.get(id)

    if (!inner) {
      inner = new Map()
      map.set(id, inner)
    }

    return this.getOrCreateSet(inner, kind)
  }
}

/** Обертка, которая записывает все изменения внутри одного вызова Rule.apply */
export class GraphTransaction implements GraphMutator {
  private added = new Set<GraphNodeId>()
  private updated = new Set<GraphNodeId>()
  private removed = new Set<GraphNodeId>()

  constructor(private readonly store: GraphStore) { }

  public get hasChanges(): boolean {
    return this.added.size > 0 || this.updated.size > 0 || this.removed.size > 0
  }

  public getDelta(): GraphDelta {
    return { added: this.added, updated: this.updated, removed: this.removed }
  }

  // Чтение делегируем напрямую
  public get = (id: GraphNodeId) => this.store.get(id)
  public getNodesByLevel = (level: IRLevel) => this.store.getNodesByLevel(level)
  public getNodesByKind = <T extends string>(kind: T) => this.store.getNodesByKind(kind)
  public getChildrenOf = (id: GraphNodeId) => this.store.getChildrenOf(id)
  public getParentOf = (id: GraphNodeId) => this.store.getParentOf(id)
  public getTargetsOf = (from: GraphNodeId, kind: EdgeKind) => this.store.getTargetsOf(from, kind)
  public getSourcesOf = (to: GraphNodeId, kind: EdgeKind) => this.store.getSourcesOf(to, kind)

  // Мутации записываем в дельту
  public add<T extends string, P extends Record<string, any>>(level: IRLevel, kind: T, props: P): GraphNode<T, P> {
    const node = this.store.add(level, kind, props)

    this.added.add(node.id)

    return node
  }

  public patch<P>(id: GraphNodeId, props: Partial<P>): void {
    this.store.patch(id, props)

    if (!this.added.has(id)) {
      this.updated.add(id)
    }
  }

  public remove(id: GraphNodeId): void {
    this.store.remove(id)

    if (this.added.has(id)) {
      this.added.delete(id) // Добавили и сразу удалили внутри одного правила — в итоговой дельте чисто
    } else {
      this.updated.delete(id)
      this.removed.add(id)
    }
  }

  public replace(oldId: GraphNodeId, newId: GraphNodeId): void {
    this.store.replace(oldId, newId)

    if (this.added.has(oldId)) {
      this.added.delete(oldId)
    } else {
      this.removed.add(oldId)
    }

    if (!this.added.has(newId)) {
      this.updated.add(newId)
    }
  }

  public appendNode(parent: GraphNodeId, child: GraphNodeId): void {
    this.store.appendNode(parent, child)
    this.markUpdated(parent)
    this.markUpdated(child)
  }

  public insertBefore(parent: GraphNodeId, child: GraphNodeId, anchor: GraphNodeId): void {
    this.store.insertBefore(parent, child, anchor)
    this.markUpdated(parent)
    this.markUpdated(child)
  }

  public link(from: GraphNodeId, to: GraphNodeId, kind: EdgeKind): void {
    this.store.link(from, to, kind)
    this.markUpdated(from)
    this.markUpdated(to)
  }

  public unlink(from: GraphNodeId, to: GraphNodeId, kind: EdgeKind): void {
    this.store.unlink(from, to, kind)
    this.markUpdated(from)
    this.markUpdated(to)
  }

  private markUpdated(id: GraphNodeId): void {
    if (!this.added.has(id) && !this.removed.has(id)) {
      this.updated.add(id)
    }
  }
}
