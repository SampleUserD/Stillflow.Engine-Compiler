import { GraphView, GraphNode, GraphMutator } from "./graph"
import { GraphStore } from "./graph-store"
import { Invariant } from "./invariant"

export interface RuleDescription<T extends string = string> {
  readonly name: string,
  readonly description: string,
  readonly targetKind: T,
  readonly inputInvariants: readonly Invariant<T>[],
  readonly outputInvariants: readonly Invariant[],
  readonly when: (node: GraphNode<T>, ctx: GraphView) => boolean,
  readonly apply: (node: GraphNode<T>, ctx: GraphMutator) => void | Promise<void>
}

export class Rule<T extends string = string> {
  public constructor(public description: RuleDescription<T>) { }

  public async execute(node: GraphNode<T>, graph: GraphStore): Promise<boolean> {
    const { name, inputInvariants, outputInvariants, when, apply } = this.description

    // 1. Проверяем предусловия
    for (const invariant of inputInvariants) {
      if (!invariant.test(node, graph)) {
        throw new Error(`[Rule: ${name}] Input invariant "${invariant.name}" failed on node #${node.id}`)
      }
    }

    if (!when(node, graph)) {
      return false
    }

    const context = graph.beginTransaction()

    await apply(node, context)

    const delta = context.getDelta()

    const touchedIds = [...delta.added, ...delta.updated]

    for (const id of touchedIds) {
      const target = graph.get(id)

      if (!target) {
        continue
      }

      for (const invariant of outputInvariants) {
        if (!invariant.test(target, graph)) {
          throw new Error(`[Rule: ${name}] Output invariant "${invariant.name}" failed on node #${id} (${target.kind})`)
        }
      }
    }

    return context.hasChanges
  }
}