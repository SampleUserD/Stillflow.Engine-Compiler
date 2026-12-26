import { GraphNode, GraphView } from "./graph"

export class Invariant<T extends string = any> {
  public constructor(readonly name: string, readonly description: string, readonly test: (node: GraphNode<T>, graph: GraphView) => boolean) { }

  public and<U extends T>(other: Invariant<U>): Invariant<U> {
    return new Invariant(`(${this.name} ∧ ${other.name})`, `${this.description} AND ${other.description}`, (node, graph) => this.test(node, graph) && other.test(node, graph))
  }

  public or(other: Invariant<T>): Invariant<T> {
    return new Invariant(`(${this.name} ∨ ${other.name})`, `${this.description} OR ${other.description}`, (node, graph) => this.test(node, graph) || other.test(node, graph))
  }

  public not(): Invariant<T> {
    return new Invariant(`¬${this.name}`, `NOT (${this.description})`, (node, graph) => !this.test(node, graph))
  }
}