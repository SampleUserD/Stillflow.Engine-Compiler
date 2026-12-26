// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import {
  compileProject,
  DEFAULT_DOM_MIR_PLUGINS,
  TargetDefinition,
} from '../src/phases'
import { ModuleResolverEnv } from '../src/phases/01-module-graph'
import { LirMountInstruction, RegId } from '../src/phases/04-lir/types'
import { CodegenPlugin, emitNavTrie } from '../src/phases/05-codegen/emit-soa'

const fmtParent = (parent: RegId | '$parent', reg: (r: RegId) => string): string =>
  parent === '$parent' ? '$parent' : reg(parent)

/** Чистый тестовый DOM-плагин кодогенерации (без повторного const на уже объявленных регистрах) */
const cleanDomCodegenPlugin: CodegenPlugin = {
  name: 'clean-dom-codegen',
  priority: 10,
  mount(inst: LirMountInstruction, ctx) {
    switch (inst.op) {
      case 'CLONE_TEMPLATE': {
        const p = fmtParent(inst.parent as RegId | '$parent', ctx.reg)
        const tmpl = ctx.graph.get(inst.templateId)!.props as any
        ctx.line(`${ctx.reg(inst.dst)} = __tpl_${ctx.uid}_${inst.templateId}.content.firstChild.cloneNode(true);`)
        emitNavTrie(inst.dst, tmpl, inst.targets, ctx)
        if (!ctx.skipParentInsert) {
          ctx.line(`${p}.appendChild(${ctx.reg(inst.dst)});`)
        }
        return true
      }
      case 'CREATE_ELEMENT': {
        const p = fmtParent(inst.parent as RegId | '$parent', ctx.reg)
        ctx.line(`${ctx.reg(inst.dst)} = document.createElement(${JSON.stringify(inst.tag)});`)
        if (!ctx.skipParentInsert) {
          if (ctx.spNode.props.needsBefore) {
            ctx.line(`$before ? ${p}.insertBefore(${ctx.reg(inst.dst)}, $before) : ${p}.appendChild(${ctx.reg(inst.dst)});`)
          } else {
            ctx.line(`${p}.appendChild(${ctx.reg(inst.dst)});`)
          }
        }
        return true
      }
      case 'CREATE_TEXT': {
        const p = fmtParent(inst.parent as RegId | '$parent', ctx.reg)
        ctx.line(`${ctx.reg(inst.dst)} = document.createTextNode(${ctx.expr(inst.exprId)});`)
        if (!ctx.skipParentInsert) {
          ctx.line(`${p}.appendChild(${ctx.reg(inst.dst)});`)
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
        const p = fmtParent(inst.parent as RegId | '$parent', ctx.reg)
        const helper = ctx.requireForHelper(inst.flags)
        ctx.line(
          `${ctx.reg(inst.stateReg)} = ${helper}(${p}, () => ${ctx.expr(inst.collectionExprId)}, __sp_${ctx.uid}_${inst.itemSpId});`
        )
        return true
      }
      case 'MOUNT_IF': {
        const p = fmtParent(inst.parent as RegId | '$parent', ctx.reg)
        const helper = ctx.requireIfHelper(inst.flags)
        const branchesCode = inst.branches
          .map(
            (b) => {
              const captured = (ctx.graph.get(b.spId)!.props as any).capturedParams.map(ctx.mangle)
              const extraArgs = captured.length > 0 ? `, ${captured.join(', ')}` : ''
              return `{ cond: ${b.condExprId !== null ? `() => Boolean(${ctx.expr(b.condExprId)})` : 'null'}, mount: ($p, $b) => __sp_${ctx.uid}_${b.spId}($p, $b${extraArgs}) }`
            }
          )
          .join(', ')
        ctx.line(`${ctx.reg(inst.stateReg)} = ${helper}(${p}, [${branchesCode}]);`)
        return true
      }
      case 'MOUNT_CALL': {
        const p = fmtParent(inst.parent as RegId | '$parent', ctx.reg)
        const beforeArg = ctx.spNode.props.needsBefore ? '$before' : 'null'
        const args = inst.argExprIds.map((id) => ctx.expr(id))
        const callArgs = [p, beforeArg, ...args].join(', ')
        ctx.line(`${ctx.reg(inst.stateReg)} = __sp_${ctx.uid}_${inst.calleeSpId}(${callArgs});`)
        return true
      }
      case 'MOUNT_DYNAMIC':
        ctx.line(`${ctx.reg(inst.stateReg)} = ${ctx.expr(inst.exprId)};`)
        return true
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
      case 'PATCH_CALL': {
        const args = inst.argExprIds.map((id) => ctx.expr(id))
        ctx.line(`${ctx.reg(inst.stateReg)}(_dirty${args.length > 0 ? ', ' + args.join(', ') : ''});`)
        return true
      }
      case 'PATCH_IF': {
        const allCaptured = new Set<string>()
        for (const b of inst.branches) {
          const captured = (ctx.graph.get(b.spId)!.props as any).capturedParams.map(ctx.mangle)
          for (const name of captured) allCaptured.add(name)
        }
        const extraArgs = allCaptured.size > 0 ? `, ${Array.from(allCaptured).join(', ')}` : ''
        ctx.line(`${ctx.reg(inst.stateReg)}.patch(_dirty${extraArgs});`)
        return true
      }
      case 'PATCH_FOR':
      case 'PATCH_DYNAMIC':
        ctx.line(`${ctx.reg(inst.stateReg)}.patch(_dirty);`)
        return true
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

const RUNTIME_TEST_TARGET: TargetDefinition = {
  targetId: 'dom',
  mirPlugins: DEFAULT_DOM_MIR_PLUGINS,
  codegenPlugins: [cleanDomCodegenPlugin],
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

/**
 * Исполняет скомпилированный ESM-модуль в текущем jsdom-окружении,
 * подставляя лёгкий рантайм для __if_* и __for_* хелперов.
 */
function instantiateCompiledModule(code: string, initialState: Record<string, unknown>) {
  // Убираем import-строки и превращаем export function mount_app в return mount_app
  const runnableBody = code
    .replace(/^import\s+.*$/gm, '')
    .replace('export function mount_app', 'function mount_app')

  const stateKeys = Object.keys(initialState)
  const stateValues = Object.values(initialState)

  // Мини-рантайм для проверки If и SoA-For в jsdom
  const runtimePrelude = `
    const __makeIf = ($parent, branches) => {
      let activeIdx = -1;
      let activeUpdate = null;
      const anchor = document.createComment('if');
      $parent.appendChild(anchor);
      const prevStaticSibling = anchor.previousSibling;

      const sync = (_dirty, ...capturedArgs) => {
        let nextIdx = -1;
        for (let i = 0; i < branches.length; i++) {
          if (branches[i].cond === null || branches[i].cond()) {
            nextIdx = i;
            break;
          }
        }
        if (nextIdx !== activeIdx) {
          if (activeUpdate?.unmount) activeUpdate.unmount();
          if (activeIdx !== -1) {
            if (activeUpdate?.unmount) activeUpdate.unmount();
            while (anchor.previousSibling && anchor.previousSibling !== prevStaticSibling) {
              anchor.previousSibling.remove();
            }
          }
          activeIdx = nextIdx;
          activeUpdate = nextIdx !== -1 ? branches[nextIdx].mount($parent, anchor) : null;
        } else if (activeUpdate) {
          activeUpdate(_dirty, ...capturedArgs);
        }
      };

      sync(0x7fffffff);
      return {
        patch: sync,
        unmount() {
          if (activeUpdate?.unmount) activeUpdate.unmount();
          while (anchor.previousSibling && anchor.previousSibling !== prevStaticSibling) {
            anchor.previousSibling.remove();
          }
          anchor.remove();
        }
      };
    };

    const __makeFor = ($parent, getList, driverFactory) => {
      const driver = driverFactory();
      const sync = (_dirty) => {
        const list = getList() || [];
        if (list.length === 0) {
          $parent.textContent = '';
          driver.clear();
          return;
        }
        for (let i = 0; i < list.length; i++) {
          if (i >= driver.__roots.length) {
            const el = driver.create(list[i], i);
            $parent.appendChild(el);
          } else {
            driver.patch(i, _dirty, list[i]);
          }
        }
        while (driver.__roots.length > list.length) {
          const last = driver.__roots.length - 1;
          driver.__roots[last].remove();
          driver.remove(last);
        }
      };
      sync(0x7fffffff);
      return {
        driver,
        patch: sync,
        unmount() {
          $parent.textContent = '';
          driver.clear();
        }
      };
    };

    const __if_0 = __makeIf, __if_1 = __makeIf, __if_2 = __makeIf, __if_3 = __makeIf;
    const __for_1 = __makeFor, __for_3 = __makeFor, __for_5 = __makeFor, __for_7 = __makeFor, __for_9 = __makeFor, __for_11 = __makeFor, __for_13 = __makeFor, __for_15 = __makeFor;
  `

  const factory = new Function(
    `${runtimePrelude}\n${runnableBody}\nreturn { mount_app, __setState: (k, v) => eval(k + ' = v') };`
  )

  return factory(...stateValues) as {
    mount_app: (parent: Element) => ((dirty?: number) => void) & { unmount?: () => void }
    __setState: (varName: string, val: unknown) => void
  }
}

describe('Stillflow Real DOM Execution (jsdom)', () => {
  it('1. Монтирует шаблон в jsdom и точечно обновляет текст и атрибуты через _update()', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, count, 1);
        $define($root, theme, 'light');

        $(
          <div class={theme}>
            <h1>Header</h1>
            <p>Value: {count}</p>
          </div>
        );
      `,
    })

    const { code } = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: RUNTIME_TEST_TARGET,
    })

    const container = document.createElement('div')
    const mod = instantiateCompiledModule(code, { count_1: 1, theme_0: 'light' })
    const update = mod.mount_app(container)

    expect(container.innerHTML).toBe('<div class="light"><h1>Header</h1><p>Value: <!---->1</p></div>')

    // Мутируем состояние и вызываем реактивный патч
    mod.__setState('count_1', 42)
    mod.__setState('theme_0', 'dark')
    update(0x7fffffff)

    expect(container.innerHTML).toBe('<div class="dark"><h1>Header</h1><p>Value: <!---->42</p></div>')
  })

  it('2. Рендерит рекурсивный компонент <TreeNode /> в глубину на 3 уровня и обновляет узлы без переполнения стека', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, tree, null);

        function TreeNode(node) {
          return (
            <div class="node">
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

    const { code } = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: RUNTIME_TEST_TARGET,
    })

    const initialTree = {
      title: 'Root',
      child: {
        title: 'Level 1',
        child: {
          title: 'Level 2',
          child: null,
        },
      },
    }

    const container = document.createElement('div')
    const mod = instantiateCompiledModule(code, {})

    mod.__setState('tree_1', initialTree)

    const update = mod.mount_app(container)

    const spansBefore = Array.from(container.querySelectorAll('span')).map((el) => el.textContent)
    expect(spansBefore).toEqual(['Root', 'Level 1', 'Level 2'])

    // Обновляем дерево (меняем заголовки и обрезаем 3-й уровень)
    mod.__setState('tree_1', {
      title: 'Root Updated',
      child: {
        title: 'Level 1 Updated',
        child: null,
      },
    })
    update(0x7fffffff)

    const spansAfter = Array.from(container.querySelectorAll('span')).map((el) => el.textContent)
    expect(spansAfter).toEqual(['Root Updated', 'Level 1 Updated'])
  })

  it('3. Рендерит SoA-таблицу (<for>) в jsdom, обновляет строки и корректно очищает контейнер', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, rows, []);

        $(
          <table>
            <tbody>
              <for each={rows} as={row}>
                <tr>
                  <td>{row.id}</td>
                  <td>{row.label}</td>
                </tr>
              </for>
            </tbody>
          </table>
        );
      `,
    })

    const { code } = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: RUNTIME_TEST_TARGET,
    })

    const container = document.createElement('div')
    const mod = instantiateCompiledModule(code, {})

    mod.__setState('rows_1', [
      { id: 1, label: 'Alpha' },
      { id: 2, label: 'Beta' },
    ])

    const update = mod.mount_app(container)

    const tbody = container.querySelector('tbody')!
    expect(tbody.children).toHaveLength(2)
    expect(tbody.children[0].textContent).toBe('1Alpha')
    expect(tbody.children[1].textContent).toBe('2Beta')

    // Обновляем данные строк
    mod.__setState('rows_1', [
      { id: 1, label: 'Alpha!' },
      { id: 2, label: 'Beta!' },
      { id: 3, label: 'Gamma!' },
    ])
    update(0x7fffffff)

    expect(tbody.children).toHaveLength(3)
    expect(tbody.children[0].textContent).toBe('1Alpha!')
    expect(tbody.children[2].textContent).toBe('3Gamma!')

    // Очистка списка
    mod.__setState('rows_1', [])
    update(0x7fffffff)
    expect(tbody.innerHTML).toBe('')
  })
})
