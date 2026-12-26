import { describe, expect, it } from 'vitest'
import {
  compileProject,
  DEFAULT_DOM_MIR_PLUGINS,
  GraphStore,
  TargetDefinition,
} from '../src/phases'
import { Invariant } from '../src/core/invariant'
import { Rule } from '../src/core/rule'
import { RuleSet } from '../src/core/rule-set'
import { ModuleResolverEnv } from '../src/phases/01-module-graph'
import { ForFlags, LirMountInstruction, LirMountOpProps } from '../src/phases/04-lir/types'
import { CodegenPlugin, emitNavTrie } from '../src/phases/05-codegen/emit-soa'

const testDomCodegenPlugin: CodegenPlugin = {
  name: 'test-dom-codegen',
  priority: 10,
  mount(inst: LirMountInstruction, ctx) {
    switch (inst.op) {
      case 'CLONE_TEMPLATE': {
        const tmpl = ctx.graph.get(inst.templateId)!.props as any
        ctx.line(`const ${ctx.reg(inst.dst)} = __tpl_${ctx.uid}_${inst.templateId}.content.firstChild.cloneNode(true);`)
        emitNavTrie(inst.dst, tmpl, inst.targets, ctx)
        if (!ctx.skipParentInsert) {
          ctx.line(`${inst.parent}.appendChild(${ctx.reg(inst.dst)});`)
        }
        return true
      }
      case 'CREATE_ELEMENT': {
        ctx.line(`const ${ctx.reg(inst.dst)} = document.createElement(${JSON.stringify(inst.tag)});`)
        if (!ctx.skipParentInsert) {
          ctx.line(`${inst.parent}.appendChild(${ctx.reg(inst.dst)});`)
        }
        return true
      }
      case 'CREATE_TEXT': {
        ctx.line(`const ${ctx.reg(inst.dst)} = document.createTextNode(${ctx.expr(inst.exprId)});`)
        if (!ctx.skipParentInsert) {
          ctx.line(`${inst.parent}.appendChild(${ctx.reg(inst.dst)});`)
        }
        return true
      }
      case 'SET_TEXT':
        ctx.line(`${ctx.reg(inst.dst)}.data = ${ctx.expr(inst.exprId)};`)
        return true
      case 'SET_STATIC_ATTR':
        ctx.line(`${ctx.reg(inst.target)}.setAttribute(${JSON.stringify(inst.name)}, ${JSON.stringify(inst.value)});`)
        return true
      case 'SET_EXPR_ATTR':
        if (inst.targetKind === 'event') {
          ctx.line(`${ctx.reg(inst.target)}.addEventListener(${JSON.stringify(inst.name)}, ${ctx.expr(inst.exprId)});`)
        } else if (inst.targetKind === 'prop') {
          ctx.line(`${ctx.reg(inst.target)}.${inst.name} = ${ctx.expr(inst.exprId)};`)
        } else {
          ctx.line(`${ctx.reg(inst.target)}.setAttribute(${JSON.stringify(inst.name)}, ${ctx.expr(inst.exprId)});`)
        }
        return true
      case 'MOUNT_FOR': {
        const helper = ctx.requireForHelper(inst.flags)
        ctx.line(
          `const ${ctx.reg(inst.stateReg)} = ${helper}(${inst.parent}, () => ${ctx.expr(inst.collectionExprId)}, __sp_${ctx.uid}_${inst.itemSpId});`
        )
        return true
      }
      case 'MOUNT_IF': {
        const helper = ctx.requireIfHelper(inst.flags)
        ctx.line(`const ${ctx.reg(inst.stateReg)} = ${helper}(${inst.parent});`)
        return true
      }
      case 'MOUNT_DYNAMIC':
        ctx.line(`const ${ctx.reg(inst.stateReg)} = ${ctx.expr(inst.exprId)};`)
        return true
      case 'MOUNT_CALL': {
        const args = inst.argExprIds.map((id) => ctx.expr(id))
        const callArgs = [inst.parent, 'null', ...args].join(', ')
        ctx.line(`const ${ctx.reg(inst.stateReg)} = __sp_${ctx.uid}_${inst.calleeSpId}(${callArgs});`)
        return true
      }
    }

    return false
  },
  patch(inst, ctx) {
    switch (inst.op) {
      case 'PATCH_TEXT':
        ctx.line(`${ctx.reg(inst.target)}.data = ${ctx.expr(inst.exprId)};`)
        return true
      case 'PATCH_ATTR':
        if (inst.targetKind === 'prop') {
          ctx.line(`${ctx.reg(inst.target)}.${inst.name} = ${ctx.expr(inst.exprId)};`)
        } else {
          ctx.line(`${ctx.reg(inst.target)}.setAttribute(${JSON.stringify(inst.name)}, ${ctx.expr(inst.exprId)});`)
        }
        return true
      case 'PATCH_FOR':
      case 'PATCH_IF':
      case 'PATCH_DYNAMIC':
        ctx.line(`${ctx.reg(inst.stateReg)}.patch(_dirty);`)
        return true
      case 'PATCH_CALL': {
        const args = inst.argExprIds.map((id) => ctx.expr(id))
        ctx.line(`${ctx.reg(inst.stateReg)}(_dirty${args.length > 0 ? ', ' + args.join(', ') : ''});`)
        return true
      }
    }

    return false
  },
  unmount(inst, ctx) {
    if (inst.op === 'UNMOUNT_STATE') {
      ctx.line(`${ctx.reg(inst.stateReg)}.unmount();`)
      return true
    }
    return false
  },
}

const DEFAULT_TEST_TARGET: TargetDefinition = {
  targetId: 'dom',
  mirPlugins: DEFAULT_DOM_MIR_PLUGINS,
  codegenPlugins: [testDomCodegenPlugin],
}

function createVirtualEnv(files: Record<string, string>): ModuleResolverEnv {
  return {
    readFile(filePath) {
      const content = files[filePath]
      if (content === undefined) {
        throw new Error(`Virtual FS: file not found "${filePath}"`)
      }
      return content
    },
    resolve(specifier, importer) {
      if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')) {
        const baseDir = specifier.startsWith('/')
          ? ''
          : importer.slice(0, importer.lastIndexOf('/'))
        const rawPath = specifier.startsWith('/')
          ? specifier
          : `${baseDir}/${specifier.replace(/^\.\//, '')}`
        const withExt =
          rawPath.endsWith('.tsx') || rawPath.endsWith('.ts') ? rawPath : `${rawPath}.tsx`
        return { kind: 'internal', path: withExt }
      }
      return { kind: 'external', specifier }
    },
  }
}

describe('Stillflow Edge Cases & Core Graph Invariants', () => {
  it('1. GraphTransaction: добавление и немедленное удаление в одном правиле схлопываются в No-op', () => {
    const store = new GraphStore()
    const tx = store.beginTransaction()

    const temp = tx.add('HIR', 'hir.Text', { value: 'temp' })
    tx.patch(temp.id, { value: 'updated' })
    tx.remove(temp.id)

    const delta = tx.getDelta()
    expect(tx.hasChanges).toBe(false)
    expect(delta.added.size).toBe(0)
    expect(delta.updated.size).toBe(0)
    expect(delta.removed.size).toBe(0)
    expect(store.get(temp.id)).toBeUndefined()
  })

  it('2. GraphStore.replace сохраняет parentMap при переносе детей на новый узел', () => {
    const store = new GraphStore()
    const parent = store.add('HIR', 'hir.Scope', {})
    const oldChild = store.add('HIR', 'hir.Element', { tag: 'div' })
    const grandChild = store.add('HIR', 'hir.Text', { value: 'hello' })

    store.appendNode(parent.id, oldChild.id)
    store.appendNode(oldChild.id, grandChild.id)

    const newChild = store.add('MIR', 'mir.StaticTemplate', { html: '<div>hello</div>' })
    store.replace(oldChild.id, newChild.id)
    store.appendNode(newChild.id, grandChild.id)

    expect(store.get(oldChild.id)).toBeUndefined()
    expect(store.getParentOf(newChild.id)).toBe(parent.id)
    expect(store.getParentOf(grandChild.id)).toBe(newChild.id)
    expect(store.getChildrenOf(parent.id)).toEqual([newChild.id])
  })

  it('3. RuleSet прерывает зациклившиеся правила по достижении maximumIterations', async () => {
    const store = new GraphStore()
    store.add('HIR', 'hir.TestToggle', { flag: false })

    const toggleRule = new Rule<'hir.TestToggle'>({
      name: 'OscillateFlag',
      description: 'Намеренно переключает флаг туда-обратно на каждой итерации',
      targetKind: 'hir.TestToggle',
      inputInvariants: [],
      outputInvariants: [],
      when: () => true,
      apply: (node, ctx) => {
        ctx.patch(node.id, { flag: !node.props.flag })
      },
    })

    const ruleSet = new RuleSet({
      name: 'InfiniteLoopPass',
      strategy: 'fixpoint',
      maximumIterations: 5,
      rules: [toggleRule],
    })

    await expect(ruleSet.run(store)).rejects.toThrow(/Exceeded maximum iterations \(5\)/)
  })

  it('4. Invariant combinators (and / or / not) формируют точную диагностику', () => {
    const store = new GraphStore()
    const node = store.add('HIR', 'hir.Node', { a: true, b: false })

    const hasA = new Invariant('HasA', 'a === true', (n) => n.props.a === true)
    const hasB = new Invariant('HasB', 'b === true', (n) => n.props.b === true)

    expect(hasA.and(hasB).test(node, store)).toBe(false)
    expect(hasA.or(hasB).test(node, store)).toBe(true)
    expect(hasA.and(hasB.not()).test(node, store)).toBe(true)
    expect(hasA.and(hasB.not()).name).toBe('(HasA ∧ ¬HasB)')
  })

  it('5. NavTrie выбирает кратчайший путь: .firstChild для начала и .lastChild для конца списка', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, firstVal, '1');
        $define($root, lastVal, '5');

        $(
          <ul>
            <li>{firstVal}</li>
            <li>Static 2</li>
            <li>Static 3</li>
            <li>Static 4</li>
            <li>{lastVal}</li>
          </ul>
        );
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: DEFAULT_TEST_TARGET,
    })

    // Первый ребёнок (index 0 из 5 -> cost 1 vs 5) берётся через .firstChild
    expect(result.code).toContain('_r0.firstChild.firstChild')
    // Последний ребёнок (index 4 из 5 -> cost 5 vs 1) берётся через .lastChild
    expect(result.code).toContain('_r0.lastChild.firstChild')
  })

  it('6. Сбрасывает ForFlags.IS_EXCLUSIVE, если у родителя <for> есть соседние элементы', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, items, []);

        $(
          <div>
            <header>Header</header>
            <for each={items} as={it}>
              <span>{it}</span>
            </for>
            <footer>Footer</footer>
          </div>
        );
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: DEFAULT_TEST_TARGET,
    })

    const mountOps = Array.from(result.graph.getNodesByKind('lir.MountOp')).map(
      (n) => (n.props as LirMountOpProps).instruction
    )
    const mountFor = mountOps.find((op) => op.op === 'MOUNT_FOR')
    expect(mountFor).toBeDefined()
    if (mountFor && mountFor.op === 'MOUNT_FOR') {
      // Шаблон строки запекаем -> IS_SOA есть, но IS_EXCLUSIVE сброшен из-за <header> и <footer>
      expect(mountFor.flags & ForFlags.IS_SOA).toBe(ForFlags.IS_SOA)
      expect(mountFor.flags & ForFlags.IS_EXCLUSIVE).toBe(0)
    }
  })

  it('7. Корректно компилирует цепочку <if> / <elif> / <else> со смешанной статикой и реактивностью', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, status, 'loading');
        $define($root, errorMsg, 'Fail');

        $(
          <main>
            <if cond={status === 'loading'}>
              <span>Loading...</span>
            </if>
            <elif cond={status === 'error'}>
              <p class="err">{errorMsg}</p>
            </elif>
            <else>
              <div>Done</div>
            </else>
          </main>
        );
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: DEFAULT_TEST_TARGET,
    })

    const subprograms = Array.from(result.graph.getNodesByKind('lir.SubProgram'))
    const branchSps = subprograms.filter((sp) => (sp.props as any).kind === 'branch')
    expect(branchSps).toHaveLength(3)
    expect(result.code).toContain('Loading...')
    expect(result.code).toContain('Done')
  })

  it('8. Обнаруживает рекурсивный компонент и не уходит в бесконечный инлайнинг', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, tree, null);

        function TreeNode(node) {
          return (
            <div>
              <span>{node.title}</span>
              <if cond={node.child}>
                <TreeNode node={node.child} />
              </if>
            </div>
          );
        }

        $(<TreeNode node={tree} />);
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: DEFAULT_TEST_TARGET,
    })

    console.log(result.code)

    // Если рекурсивный компонент ещё не имеет отдельного lowering-плагина, ожидаем осмысленную ошибку от плагина LIR,
    // а не зависание HirInlinePass на 200 итерациях!
    expect(result.code).toContain('function __sp_0_')
    expect(result.code).toContain('node_0.title')
  })

  it('9. Обнаруживает циклические реэкспорты между модулями без зависания', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        import { Foo } from './a';
        $(<div>{Foo}</div>);
      `,
      '/a.tsx': `
        export { Foo } from './b';
      `,
      '/b.tsx': `
        export { Foo } from './a';
      `,
    })

    await expect(
      compileProject({
        entryPath: '/entry.tsx',
        env,
        defaultTarget: DEFAULT_TEST_TARGET,
      })
    ).rejects.toThrow(/Circular re-export detected for "Foo"/)
  })
})
