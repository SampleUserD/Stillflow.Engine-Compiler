import { describe, expect, it } from 'vitest'
import {
  compileProject,
  DEFAULT_DOM_MIR_PLUGINS,
  TargetDefinition,
} from '../src/phases'
import { ModuleResolverEnv } from '../src/phases/01-module-graph'
import { ForFlags, LirMountInstruction, LirMountOpProps } from '../src/phases/04-lir/types'
import { CodegenPlugin, emitNavTrie } from '../src/phases/05-codegen/emit-soa'

/** Минимальный тестовый плагин кодогенерации для DOM-инструкций */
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
        ctx.line(`${ctx.reg(inst.stateReg)}.patch(_dirty);`)
        return true
      case 'PATCH_IF':
        ctx.line(`${ctx.reg(inst.stateReg)}.patch(_dirty);`)
        return true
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

/** Виртуальная файловая система в памяти для мгновенного прогона многомодульных тестов */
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


describe('Stillflow 5-Phase Graph Compiler Pipeline', () => {
  it('1. Запекает статическое поддерево в <template> и генерирует точечные патчи по dirty_mask', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, count, 0);
        $define($root, cls, 'active');

        $(
          <div class={cls}>
            <span>Static title</span>
            <p>Count: {count}</p>
          </div>
        );
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: DEFAULT_TEST_TARGET,
    })

    // Проверяем, что HTML запечён в template, а в коде есть маска _dirty и патч текста/атрибута
    expect(result.code).toContain("document.createElement('template')")
    expect(result.code).toContain('Static title')
    expect(result.code).toContain('if (_dirty &')
    expect(result.code).toContain('export function mount_app($parent)')
  })

  it('2. Разрешает многомодульные импорты и схлопывает barrel-реэкспорты (export * / reexport)', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        import { Badge } from './ui/index';
        $define($root, label, 'Hello');
        $(<section><Badge text={label} /></section>);
      `,
      '/ui/index.tsx': `
        export * from './badge';
      `,
      '/ui/badge.tsx': `
        export function Badge(text) {
          return <span class="badge">{text}</span>;
        }
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: DEFAULT_TEST_TARGET,
    })

    // Компонент Badge должен быть разрешён сквозь barrel и заинлайнен в итоговый шаблон
    // expect(result.code).toContain('class=\\"badge\\"')
    expect(Array.from(result.graph.getNodesByKind('hir.ComponentCall'))).toHaveLength(0)
  })

  it('3. Инлайнит многократные вызовы компонента (Zero-Copy + Clone) с изоляцией параметров', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, first, 'A');
        $define($root, second, 'B');

        function Item(val) {
          return <li>{val}</li>;
        }

        $(
          <ul>
            <Item val={first} />
            <Item val={second} />
          </ul>
        );
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: DEFAULT_TEST_TARGET,
    })

    // Оба вызова заинлайнены, ни одного hir.ComponentCall не осталось
    expect(Array.from(result.graph.getNodesByKind('hir.ComponentCall'))).toHaveLength(0)
    expect(result.code).toContain('first_0')
    expect(result.code).toContain('second_1')
  })

  it('4. Выбирает SoA-цикл (ForFlags.IS_SOA), когда <for> — единственный ребёнок и шаблон запекаем', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, rows, []);

        $(
          <table>
            <tbody>
              <for each={rows} as={item}>
                <tr>
                  <td>{item.id}</td>
                  <td>{item.label}</td>
                </tr>
              </for>
            </tbody>
          </table>
        );
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: DEFAULT_TEST_TARGET,
    })

    // Проверяем, что сгенерирован soa-driver с колонками _c*, методами swap/patch/clear и флагом IS_SOA
    const subprograms = Array.from(result.graph.getNodesByKind('lir.SubProgram'))
    const soaDriver = subprograms.find((sp) => (sp.props as any).kind === 'soa-driver')
    expect(soaDriver).toBeDefined()

    expect(result.code).toContain('const __roots = []')
    expect(result.code).toContain('function swap($parent, i, j)')
    expect(result.code).toContain('function patch(')

    const mountOps = Array.from(result.graph.getNodesByKind('lir.MountOp')).map(
      (n) => (n.props as LirMountOpProps).instruction
    )
    const mountFor = mountOps.find((op) => op.op === 'MOUNT_FOR')
    expect(mountFor).toBeDefined()
    if (mountFor && mountFor.op === 'MOUNT_FOR') {
      expect(mountFor.flags & ForFlags.IS_SOA).toBe(ForFlags.IS_SOA)
      expect(mountFor.flags & ForFlags.IS_EXCLUSIVE).toBe(ForFlags.IS_EXCLUSIVE)
    }
  })

  it('5. Переключается на AoS-цикл (без IS_SOA), если внутри <for> есть структурная динамика (<if>)', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, rows, []);

        $(
          <ul>
            <for each={rows} as={item}>
              <li>
                <if cond={item.active}>
                  <b>{item.name}</b>
                </if>
              </li>
            </for>
          </ul>
        );
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: DEFAULT_TEST_TARGET,
    })

    // Из-за <if> внутри <li> шаблон не запекается в StaticTemplate -> должен быть выбран AoS (loop-item)
    const subprograms = Array.from(result.graph.getNodesByKind('lir.SubProgram'))
    expect(subprograms.some((sp) => (sp.props as any).kind === 'soa-driver')).toBe(false)
    expect(subprograms.some((sp) => (sp.props as any).kind === 'loop-item')).toBe(true)

    const mountOps = Array.from(result.graph.getNodesByKind('lir.MountOp')).map(
      (n) => (n.props as LirMountOpProps).instruction
    )
    const mountFor = mountOps.find((op) => op.op === 'MOUNT_FOR')
    expect(mountFor).toBeDefined()
    if (mountFor && mountFor.op === 'MOUNT_FOR') {
      expect(mountFor.flags & ForFlags.IS_SOA).toBe(0)
    }
  })
})
