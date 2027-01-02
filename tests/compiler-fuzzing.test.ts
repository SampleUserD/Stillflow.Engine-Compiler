// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import {
  compileProject,
  DEFAULT_DOM_MIR_PLUGINS,
  TargetDefinition,
} from '../src/phases'
import { ModuleResolverEnv } from '../src/phases/01-module-graph'
import { DEFAULT_DOM_CODEGEN_PLUGINS } from '../src/phases/05-codegen/dom-plugin'
import { emitSpecializedHelpersModule } from '../src/phases/05-codegen/emit-helpers'

interface MockDelta<T> {
  addes: number
  swaps: Map<number, number>
  insert_ids: number[]
  insert_items: T[]
  insert_keys: number[]
  update_keys: string[]
  update_ids: number[]
  update_items: T[]
  removes: Set<number>
  replaces: boolean
  clears: boolean
}

type MockCollection<T> = ReturnType<typeof createMockFlushableCollection<T>>

function createMockFlushableCollection<T>(initial: T[] = []) {
  let items: T[] = [...initial]

  const makeEmptyDelta = (): MockDelta<T> => ({
    addes: 0,
    swaps: new Map(),
    insert_ids: [],
    insert_items: [],
    insert_keys: [],
    update_keys: [],
    update_ids: [],
    update_items: [],
    removes: new Set(),
    replaces: false,
    clears: false,
  })

  let front = makeEmptyDelta()
  let back = makeEmptyDelta()

  if (initial.length > 0) {
    front.addes = initial.length
  }

  return {
    get size() {
      return items.length
    },
    at(index: number): T {
      return items[index]
    },
    attach(values: T[]) {
      front.addes += values.length
      items.push(...values)
    },
    deserialize(nextItems: T[]) {
      items = [...nextItems]
      front.clears = true
      front.addes = nextItems.length
    },
    clear() {
      items = []
      front.clears = true
    },
    flush(): MockDelta<T> {
      front.replaces = front.addes > 0 && front.clears
      front.clears = front.addes <= 0 && front.clears
      front.addes = front.replaces ? 0 : front.addes

      const tmp = front
      front = back
      back = tmp
      front = makeEmptyDelta()
      return back
    },
    for_each(fn: (item: T, index: number) => void): void {
      for (let index = 0; index < items.length; index++) {
        fn(items[index], index)
      }
    }
  }
}

const FUZZ_DOM_TARGET: TargetDefinition = {
  targetId: 'dom',
  runtimePkg: '@stillflow/engine',
  helpersPkg: 'stillflow:helpers',
  mirPlugins: DEFAULT_DOM_MIR_PLUGINS,
  codegenPlugins: DEFAULT_DOM_CODEGEN_PLUGINS,
}

function createRng(seed: number) {
  let state = seed >>> 0
  return () => {
    state |= 0
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface FuzzTreeNode {
  readonly id: number
  readonly label: string
  readonly children: MockCollection<FuzzTreeNode>
}

function buildRandomTree(
  rng: () => number,
  maxDepth: number,
  curDepth = 0,
  counter = { v: 0 }
): FuzzTreeNode {
  const id = counter.v++
  const branchFactor = curDepth >= maxDepth ? 0 : Math.floor(rng() * 3)
  const childList: FuzzTreeNode[] = []

  for (let i = 0; i < branchFactor; i++) {
    childList.push(buildRandomTree(rng, maxDepth, curDepth + 1, counter))
  }

  return {
    id,
    label: `N${id}`,
    children: createMockFlushableCollection(childList),
  }
}

function countTreeNodes(node: FuzzTreeNode): number {
  let total = 1
  for (let i = 0; i < node.children.size; i++) {
    total += countTreeNodes(node.children.at(i))
  }
  return total
}

function createVirtualEnv(files: Record<string, string>): ModuleResolverEnv {
  return {
    readFile(filePath) {
      const content = files[filePath]
      if (content === undefined) throw new Error(`Virtual FS: file not found "${filePath}"`)
      return content
    },
    resolve(specifier, importer) {
      if (specifier.startsWith('./') || specifier.startsWith('/')) {
        const baseDir = specifier.startsWith('/') ? '' : importer.slice(0, importer.lastIndexOf('/'))
        const rawPath = specifier.startsWith('/') ? specifier : `${baseDir}/${specifier.replace(/^\.\//, '')}`
        const withExt = rawPath.endsWith('.tsx') || rawPath.endsWith('.ts') ? rawPath : `${rawPath}.tsx`
        return { kind: 'internal', path: withExt }
      }
      return { kind: 'external', specifier }
    },
  }
}

function runCompiledBundle(moduleCode: string, helpersCode: string) {
  const cleanHelpers = helpersCode.replace(/^export\s+/gm, '')
  const cleanModule = moduleCode
    .replace(/^import\s+.*$/gm, '')
    .replace('export function mount_app', 'function mount_app')

  const factory = new Function(
    `${cleanHelpers}\n${cleanModule}\nreturn { mount_app, __set: (k, v) => eval(k + ' = v'), __get: (k) => eval(k) };`
  )

  return factory() as {
    mount_app: (parent: Element) => ((dirty?: number) => void) & { unmount?: () => void }
    __set: (k: string, v: unknown) => void
    __get: (k: string) => unknown
  }
}

function generateFuzzProgram(rng: () => number, seedIndex: number): string {
  const useInlineBadge = rng() > 0.3
  const useElif = rng() > 0.4
  const useNestedFor = rng() > 0.45
  const maxTreeDepth = 2 + Math.floor(rng() * 3) // 2..4

  const badgeComponent = useInlineBadge
    ? `
      function Badge(text, active) {
        $define($self, clicks, 0);
        return (
          <span class={active ? 'badge-on' : 'badge-off'} onclick={() => { clicks += 1; }}>
            [{text}:{clicks}]
          </span>
        );
      }
    `
    : ''

  const conditionalBlock = useElif
    ? `
      <if cond={mode === 0}>
        <div class="mode-0">ModeZero:{counter}</div>
      </if>
      <elif cond={mode === 1}>
        <div class="mode-1">ModeOne:{counter}</div>
      </elif>
      <else>
        <div class="mode-other">ModeOther:{counter}</div>
      </else>
    `
    : `
      <if cond={mode === 0}>
        <div class="mode-0">ModeZero:{counter}</div>
      </if>
      <else>
        <div class="mode-other">ModeOther:{counter}</div>
      </else>
    `

  const listBlock = useNestedFor
    ? `
      <ul class="list">
        <for each={items} as={item} index={idx}>
          <li data-idx={idx}>
            <b>{item.title}</b>
            ${useInlineBadge ? '<Badge text={item.title} active={mode === 0} />' : ''}
            <for each={item.tags} as={tag}>
              <em class="tag">{tag}</em>
            </for>
          </li>
        </for>
      </ul>
    `
    : `
      <ul class="list">
        <for each={items} as={item} index={idx}>
          <li data-idx={idx}>
            <b>{item.title}</b>
            ${useInlineBadge ? '<Badge text={item.title} active={mode === 0} />' : ''}
          </li>
        </for>
      </ul>
    `

  return `
    // Seed #${seedIndex}
    $define($root, mode, 0);
    $define($root, counter, 10);
    $define($root, items, null);
    $define($root, tree, null);

    ${badgeComponent}

    function FuzzTree(node, depth) {
      return (
        <div class="tree-node" data-depth={depth}>
          <span>{node.label}</span>
          <if cond={depth < ${maxTreeDepth}}>
            <div class="tree-children">
              <for each={node.children} as={child}>
                <FuzzTree node={child} depth={depth + 1} />
              </for>
            </div>
          </if>
        </div>
      );
    }

    $(
      <section class="fuzz-root">
        ${conditionalBlock}
        ${listBlock}
        <if cond={tree !== null}>
          <FuzzTree node={tree} depth={0} />
        </if>
      </section>
    );
  `
}

describe('Stillflow Compiler Fuzzing (FlushableCollection + Branches + Loops + Recursion)', () => {
  const SEEDS_COUNT = 300

  for (let seed = 1; seed <= SEEDS_COUNT; seed++) {
    it(`Seed #${seed}: компилирует, монтирует и реактивно обновляет случайную комбинацию <if>/<for>/рекурсии`, async () => {
      const rng = createRng(seed * 7919)
      const sourceCode = generateFuzzProgram(rng, seed)

      const result = await compileProject({
        entryPath: '/fuzz.tsx',
        env: createVirtualEnv({ '/fuzz.tsx': sourceCode }),
        defaultTarget: FUZZ_DOM_TARGET,
      })

      const helpersCode = emitSpecializedHelpersModule(
        result.requiredForHelpers,
        result.requiredIfHelpers
      )
      const bundle = runCompiledBundle(result.code, helpersCode)

      const modeVar = result.code.match(/let (mode_\d+)/)![1]
      const counterVar = result.code.match(/let (counter_\d+)/)![1]
      const itemsVar = result.code.match(/let (items_\d+)/)![1]
      const treeVar = result.code.match(/let (tree_\d+)/)![1]

      const itemCount = 1 + Math.floor(rng() * 5)
      const itemsColl = createMockFlushableCollection(
        Array.from({ length: itemCount }, (_, i) => ({
          title: `Row_${seed}_${i}`,
          tags: createMockFlushableCollection(
            Array.from({ length: Math.floor(rng() * 3) }, (__, t) => `t${t}`)
          ),
        }))
      )
      const initialTree = buildRandomTree(rng, 3)

      bundle.__set(modeVar, 0)
      bundle.__set(counterVar, 10)
      bundle.__set(itemsVar, itemsColl)
      bundle.__set(treeVar, initialTree)

      const container = document.createElement('div')
      const update = bundle.mount_app(container)

      // 1. Проверка начального рендера ветвления, циклов и рекурсии
      expect(container.querySelector('.mode-0')?.textContent).toBe('ModeZero:10')
      expect(container.querySelectorAll('ul.list > li')).toHaveLength(itemCount)

      const renderedTreeNodes = container.querySelectorAll('.tree-node')
      expect(renderedTreeNodes.length).toBeGreaterThanOrEqual(1)
      expect(renderedTreeNodes.length).toBeLessThanOrEqual(countTreeNodes(initialTree))

      // 2. Переключаем ветку <if>/<elif>/<else> и обновляем счётчик
      bundle.__set(modeVar, 1)
      bundle.__set(counterVar, 42)
      update(0x7fffffff)

      expect(container.querySelector('.mode-0')).toBeNull()
      const activeBranch = container.querySelector('.mode-1') ?? container.querySelector('.mode-other')
      expect(activeBranch?.textContent).toContain(':42')

      // 3. Обновляем FlushableCollection через deserialize() и сбрасываем дерево в null
      itemsColl.deserialize([
        {
          title: 'UpdatedOnly',
          tags: createMockFlushableCollection(['final']),
        },
      ])
      bundle.__set(treeVar, null)
      update(0x7fffffff)

      expect(container.querySelectorAll('ul.list > li')).toHaveLength(1)
      expect(container.querySelector('ul.list > li b')?.textContent).toBe('UpdatedOnly')
      expect(container.querySelectorAll('.tree-node')).toHaveLength(0)

      update.unmount?.()

      update.unmount?.()
      expect(container.querySelectorAll('ul.list > li')).toHaveLength(0)
      expect(container.querySelectorAll('.tree-node')).toHaveLength(0)
      expect(container.querySelector('.mode-0, .mode-1, .mode-other')).toBeNull()
    })
  }
})
