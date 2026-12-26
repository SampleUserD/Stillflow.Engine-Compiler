import { GraphStore } from "./graph-store"
import { Rule } from "./rule"

export type ExecutionStrategy = 'once' | 'fixpoint'

export interface RuleSetDescription {
  readonly name: string
  readonly rules: readonly Rule<any>[]
  readonly strategy: ExecutionStrategy
  readonly maximumIterations: number
}

export class RuleSet {
  constructor(public readonly description: RuleSetDescription) { }

  public async run(graph: GraphStore): Promise<void> {
    const { name, rules, strategy, maximumIterations } = this.description

    let iteration = 0

    while (true) {
      iteration++

      if (iteration > maximumIterations) {
        throw new Error(`[RuleSet: ${name}] Exceeded maximum iterations (${maximumIterations}). Possible infinite loop!`)
      }

      let changedInPass = false

      for (const rule of rules) {
        // Делаем снимок массива, так как правило может добавлять/удалять узлы этого kind прямо во время обхода
        const candidates = Array.from(graph.getNodesByKind(rule.description.targetKind))

        for (const node of candidates) {
          // Узел мог быть удален предыдущим срабатыванием этого же правила на этой итерации
          if (graph.get(node.id) === undefined) {
            continue
          }

          const didMutate = await rule.execute(node, graph)

          if (didMutate) {
            changedInPass = true
          }
        }
      }

      if (strategy === 'once' || !changedInPass) {
        break
      }
    }
  }
}