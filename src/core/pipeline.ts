import { GraphStore } from "./graph-store"
import { RuleSet } from "./rule-set"
import { Specification } from "./specification"

export class CompilerPipeline {
  private stages: Array<{ pass: RuleSet; postSpec?: Specification }> = []

  public pipe(pass: RuleSet, postSpec?: Specification): this {
    this.stages.push({ pass, postSpec })

    return this
  }

  public async compile(graph: GraphStore): Promise<void> {
    for (const { pass, postSpec } of this.stages) {
      await pass.run(graph)

      if (postSpec !== undefined) {
        const result = postSpec.verify(graph)

        if (!result.valid) {
          throw new Error(`Specification [${postSpec.description.name}] failed:\n${result.errors.join('\n')}`)
        }
      }
    }
  }
}