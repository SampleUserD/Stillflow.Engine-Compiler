import { GraphView, IRLevel } from "./graph"
import { Invariant } from "./invariant"

export interface SpecificationDescription {
  readonly name: string,
  readonly level: IRLevel,
  /** Глобальные условия на весь граф (например: "нет ни одного HIR-узла") */
  readonly graphInvariants: readonly ((graph: GraphView) => string | null)[],
  /** Поузловые инварианты для всех узлов указанного уровня */
  readonly nodeInvariants: readonly Invariant[]
}

export class Specification {
  constructor(public readonly description: SpecificationDescription) { }

  public verify(graph: GraphView): { valid: boolean; errors: string[] } {
    const errors: string[] = []
    const { level, graphInvariants, nodeInvariants } = this.description

    // 1. Глобальные проверки графа (например: "в графе больше нет узлов уровня HIR")
    for (const check of graphInvariants) {
      const error = check(graph)

      if (error !== null) {
        errors.push(error)
      }
    }

    // 2. Поузловые инварианты для целевого уровня IR
    for (const node of graph.getNodesByLevel(level)) {
      for (const invariant of nodeInvariants) {
        if (!invariant.test(node, graph)) {
          errors.push(`Node #${node.id} (${node.kind}) violated "${invariant.name}": ${invariant.description}`)
        }
      }
    }

    return {
      valid: errors.length === 0,
      errors
    }
  }
}