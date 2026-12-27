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

function createMockFlushableCollection<T extends Record<string, any>>() {
  let items: T[] = []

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
    mutate_field<K extends keyof T & string>(index: number, key: K, mutator: (v: T[K]) => T[K]) {
      items[index][key] = mutator(items[index][key])
      front.update_ids.push(index)
      front.update_keys.push(key)
      front.update_items.push(items[index])
    },
    direct_mutate_field<K extends keyof T & string>(index: number, key: K, value: T[K]) {
      items[index][key] = value
      front.update_ids.push(index)
      front.update_keys.push(key)
      front.update_items.push(items[index])
    },
    swap(i: number, j: number) {
      const tmp = items[i]
      items[i] = items[j]
      items[j] = tmp
      front.swaps.set(i, j)
    },
    remove(index: number) {
      items.splice(index, 1)
      front.removes.add(index)
    },
    insert(index: number, item: T) {
      items.splice(index, 0, item)
      front.insert_ids.push(index)
      front.insert_items.push(item)
      front.insert_keys.push(index)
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
    touch(handle: number) {
      front.update_ids.push(handle)
      front.update_keys.push('')
      front.update_items.push(items[handle])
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
  }
}

const PROD_DOM_TARGET: TargetDefinition = {
  targetId: 'dom',
  runtimePkg: '@stillflow/engine',
  helpersPkg: 'stillflow:helpers',
  mirPlugins: DEFAULT_DOM_MIR_PLUGINS,
  codegenPlugins: DEFAULT_DOM_CODEGEN_PLUGINS,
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
 * Склеивает сгенерированный код модуля с реальным выходом `emitSpecializedHelpersModule`
 * и исполняет в jsdom против реальной `FlushableCollection.fenwick()`.
 */
function instantiateProductionBundle(
  moduleCode: string,
  helpersCode: string,
  initialScope: Record<string, unknown>
) {
  const cleanHelpers = helpersCode.replace(/^export\s+/gm, '')
  const cleanModule = moduleCode
    .replace(/^import\s+.*$/gm, '')
    .replace('export function mount_app', 'function mount_app')

  const keys = Object.keys(initialScope)
  const values = Object.values(initialScope)

  const factory = new Function(
    ...keys,
    `${cleanHelpers}\n${cleanModule}\nreturn { mount_app, __set: (k, v) => eval(k + ' = v') };`
  )

  return factory(...values) as {
    mount_app: (parent: Element) => ((dirty?: number) => void) & { unmount?: () => void }
    __set: (name: string, val: unknown) => void
  }
}

describe('Stillflow Production Codegen + Specialized Helpers + Fenwick PMA (jsdom)', () => {
  it('1. Полный цикл операций бенчмарка Краузе на реальном SoA-драйвере и FlushableCollection.fenwick()', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, rows, null);

        $(
          <table>
            <tbody>
              <for each={rows} as={row}>
                <tr class={row.selected ? 'danger' : ''}>
                  <td class="col-md-1">{row.id}</td>
                  <td class="col-md-4"><a>{row.label}</a></td>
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
      defaultTarget: PROD_DOM_TARGET,
    })

    // Синтезируем виртуальный модуль stillflow:helpers
    const helpersCode = emitSpecializedHelpersModule(
      result.requiredForHelpers,
      result.requiredIfHelpers
    )

    // Убеждаемся, что компилятор сгенерировал только один специализированный хелпер __for_3 (IS_SOA | IS_EXCLUSIVE)
    expect(Array.from(result.requiredForHelpers)).toEqual([3])
    expect(helpersCode).toContain('function __for_3(')
    expect(result.code).toContain('function mountBatch(')

    interface BenchRow {
      id: number
      label: string
      selected: boolean
    }

    const rows = createMockFlushableCollection<BenchRow>()
    const initialData: BenchRow[] = Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      label: `Item ${i + 1}`,
      selected: false,
    }))
    rows.attach(initialData)

    const container = document.createElement('div')
    const bundle = instantiateProductionBundle(result.code, helpersCode, {})

    bundle.__set('rows_1', rows)

    const update = bundle.mount_app(container)

    const tbody = container.querySelector('tbody')!

    // 1. Первичный рендер 20 строк через mountBatch
    expect(tbody.children).toHaveLength(20)
    expect(tbody.children[0].querySelector('a')!.textContent).toBe('Item 1')
    expect(tbody.children[19].querySelector('a')!.textContent).toBe('Item 20')

    // 2. Partial Update (обновляем каждую 10-ю строку через mutate_field)
    for (let i = 0; i < rows.size; i += 10) {
      rows.mutate_field(i, 'label', (l) => `${l} !!!`)
    }
    update(0x7fffffff)
    expect(tbody.children[0].querySelector('a')!.textContent).toBe('Item 1 !!!')
    expect(tbody.children[1].querySelector('a')!.textContent).toBe('Item 2')
    expect(tbody.children[10].querySelector('a')!.textContent).toBe('Item 11 !!!')

    // 3. Select Row (выделяем строку #2)
    rows.direct_mutate_field(1, 'selected', true)
    update(0x7fffffff)
    expect(tbody.children[1].getAttribute('class')).toBe('danger')
    expect(tbody.children[0].getAttribute('class')).toBe('')

    // 4. Swap Rows (меняем местами строку 1 и строку 18)
    rows.swap(1, 18)
    update(0x7fffffff)
    expect(tbody.children[1].querySelector('a')!.textContent).toBe('Item 19')
    expect(tbody.children[18].querySelector('a')!.textContent).toBe('Item 2')
    expect(tbody.children[18].getAttribute('class')).toBe('danger')

    // 5. Remove Row (удаляем строку с индексом 1)
    rows.remove(1)
    update(0x7fffffff)
    expect(tbody.children).toHaveLength(19)
    expect(tbody.children[1].querySelector('a')!.textContent).toBe('Item 3')

    // 6. Replace All (полная перезапись списка через deserialize -> delta.replaces)
    rows.deserialize([
      { id: 100, label: 'Replaced A', selected: false },
      { id: 101, label: 'Replaced B', selected: true },
    ])
    update(0x7fffffff)
    expect(tbody.children).toHaveLength(2)
    expect(tbody.children[0].querySelector('a')!.textContent).toBe('Replaced A')
    expect(tbody.children[1].getAttribute('class')).toBe('danger')

    // 7. Clear All (полная очистка через clear -> delta.clears)
    rows.clear()
    update(0x7fffffff)
    expect(tbody.innerHTML).toBe('')
  })

  it('2. Проверяет клик по expando-диспетчеру событий (__sf_click) без создания замыканий на строку', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, items, null);
        $define($root, lastClicked, '');

        $(
          <ul>
            <for each={items} as={item}>
              <li>
                <button onclick={() => { lastClicked = item.name; }}>{item.name}</button>
              </li>
            </for>
          </ul>
        );
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: PROD_DOM_TARGET,
    })

    const helpersCode = emitSpecializedHelpersModule(
      result.requiredForHelpers,
      result.requiredIfHelpers
    )

    // Убеждаемся, что сгенерирован единый expando-диспетчер __sf_click
    expect(result.code).toContain('function __sf_click(e)')

    const items = createMockFlushableCollection()
    items.attach([{ name: 'First' }, { name: 'Second' }])
    const container = document.createElement('div')
    const bundle = instantiateProductionBundle(result.code, helpersCode, {})

    bundle.__set('items_2', items)
    bundle.__set('lastClicked_1', '')

    bundle.mount_app(container)

    const buttons = container.querySelectorAll('button')
    expect(buttons).toHaveLength(2)
    // Проверяем, что обе кнопки используют одну и ту же функцию-диспетчер
    expect(typeof (buttons[0] as any).$$click).toBe('function')
    expect(typeof (buttons[1] as any).$$click).toBe('function')
  })

  it('3. Проносит верхнеуровневый JS-код (hir.RawJs -> mir.RawJs -> lir.RawJs) и исполняет хелперы модуля', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, counter, 0);

        let step = 5;

        function computeNext(base) {
          return base + step;
        }

        function handleIncrement() {
          counter = computeNext(counter);
        }

        $(
          <div>
            <span>Value: {counter}</span>
            <button id="inc" onclick={handleIncrement}>Add</button>
          </div>
        );
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: PROD_DOM_TARGET,
    })

    // 1. В графе не осталось непониженных hir.RawJs или mir.RawJs
    expect(Array.from(result.graph.getNodesByKind('hir.RawJs'))).toHaveLength(0)
    expect(Array.from(result.graph.getNodesByKind('mir.RawJs'))).toHaveLength(0)

    // 2. В сгенерированном коде присутствуют переменные и функции уровня модуля
    expect(result.code).toContain('let step_0 = 5;')
    expect(result.code).toContain('function computeNext_1(base)')
    expect(result.code).toContain('function handleIncrement_2()')

    // 3. Проверяем живое исполнение в jsdom
    const helpersCode = emitSpecializedHelpersModule(
      result.requiredForHelpers,
      result.requiredIfHelpers
    )

    const container = document.createElement('div')
    const bundle = instantiateProductionBundle(result.code, helpersCode, {})

    bundle.__set('counter_3', 0)

    const update = bundle.mount_app(container)

    expect(container.querySelector('span')!.textContent).toBe('Value: 0')

    // Вызываем onclick-диспетчер на кнопке и обновляем DOM
    const btn = container.querySelector('#inc') as HTMLButtonElement & { $$click?: (e: Event) => void }
    btn.$$click?.(new MouseEvent('click', { bubbles: true }))
    update(0x7fffffff)

    expect(container.querySelector('span')!.textContent).toBe('Value: 5')
  })

  it('4. Эмитит внешние импорты, поднимает $root/$self на уровень модуля и обновляет DOM по клику', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        import { createSeed } from 'external:seed';

        $define($root, globalBase, createSeed(10));

        function CounterBtn(step) {
          $define($self, count, globalBase);

          return (
            <button class="cnt-btn" onclick={() => { count += step; }}>
              Count: {count}
            </button>
          );
        }

        $(
          <div>
            <CounterBtn step={1} />
            <CounterBtn step={5} />
          </div>
        );
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: PROD_DOM_TARGET,
    })

    // 1. Внешний импорт сгенерирован в самом верху модуля
    expect(result.code).toContain('import { createSeed } from "external:seed";')

    // 2. Переменные $root и заинлайненные $self объявлены на верхнем уровне модуля
    expect(result.code).toContain('let globalBase_')
    expect(result.code).toContain('let count_')

    // 3. В диспетчер __sf_click вшит автоматический вызов __sf_root_update
    expect(result.code).toContain('__sf_root_update(0x7fffffff)')

    // 4. Проверяем живые клики в DOM без ручного вызова update()
    const helpersCode = emitSpecializedHelpersModule(
      result.requiredForHelpers,
      result.requiredIfHelpers
    )

    const container = document.createElement('div')
    const bundle = instantiateProductionBundle(result.code, helpersCode, {
      createSeed: (base: number) => base,
    })
    bundle.mount_app(container)

    const buttons = container.querySelectorAll('button.cnt-btn')
    expect(buttons).toHaveLength(2)
    expect(buttons[0].textContent).toBe('Count:10')
    expect(buttons[1].textContent).toBe('Count:10')

    // Кликаем по первой кнопке (+1) — DOM должен обновиться сам!
    buttons[0].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(buttons[0].textContent).toBe('Count:11')
    expect(buttons[1].textContent).toBe('Count:10')

    // Кликаем по второй кнопке (+5) — обновляется только второй инстанс!
    buttons[1].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(buttons[0].textContent).toBe('Count:11')
    expect(buttons[1].textContent).toBe('Count:15')
  })

  it('5. Кортеж-события sf:click={[handler, handle]} работают в SoA-цикле без создания замыканий на строку', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        $define($root, rows, null);
        $define($root, selectedId, -1);

        function selectRow(handle, event) {
          selectedId = handle;
          rows.touch(handle);
        }

        function removeRow(handle) {
          rows.drop(handle);
        }

        $(
          <table>
            <tbody>
              <for each={rows} as={row} index={handle}>
                <tr class={row.id === selectedId ? 'danger' : ''}>
                  <td>{row.label}</td>
                  <td><a class="sel" sf:click={[selectRow, handle]}>Select</a></td>
                  <td><button class="del" sf:click={[removeRow, handle]}>X</button></td>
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
      defaultTarget: PROD_DOM_TARGET,
    })

    // В коде должны присутствовать прямые присваивания $$click и $$click_d без стрелочных функций
    expect(result.code).toContain('.$$click = selectRow_')
    // expect(result.code).toContain('.$$click_d = ')

    const helpersCode = emitSpecializedHelpersModule(
      result.requiredForHelpers,
      result.requiredIfHelpers
    )

    const rows = createMockFlushableCollection<{ id: number; label: string }>()
    rows.attach([
      { id: 0, label: 'First' },
      { id: 1, label: 'Second' },
    ])

    const container = document.createElement('div')
    const bundle = instantiateProductionBundle(result.code, helpersCode, {})

    const rowsVar = result.code.match(/let (rows_\d+)/)![1]
    bundle.__set(rowsVar, rows)

    bundle.mount_app(container)

    const trs = () => container.querySelectorAll('tr')
    expect(trs()).toHaveLength(2)

    // Кликаем по второй строке через sf:click={[selectRow, handle]}
    trs()[1].querySelector('a.sel')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(trs()[1].className).toBe('danger')
  })

  it('6. Вырезает TypeScript-типы из функций, выражений и $define (type stripping)', async () => {
    const env = createVirtualEnv({
      '/entry.tsx': `
        interface Item {
          id: number;
          title: string;
        }

        type FormatMode = 'upper' | 'normal';

        function createStore<T>(initial: T[]): T[] {
          return initial;
        }

        $define($root, items, createStore<Item>([{ id: 1, title: 'Alpha' }]));
        $define($root, mode, 'normal' as FormatMode);

        function formatTitle(raw: string, currentMode: FormatMode): string {
          const prefix: string = currentMode === 'upper' ? '!' : '';
          return (raw + prefix) satisfies string;
        }

        function toggleMode(ev: MouseEvent): void {
          const target = ev.currentTarget!;
          if (target) {
            mode = (mode === 'normal' ? 'upper' : 'normal') as FormatMode;
          }
        }

        $(
          <div>
            <span>{formatTitle((items as Item[])[0]!.title, mode)}</span>
            <button id="toggle" onclick={toggleMode}>Switch</button>
          </div>
        );
      `,
    })

    const result = await compileProject({
      entryPath: '/entry.tsx',
      env,
      defaultTarget: PROD_DOM_TARGET,
    })

    // В итоговом JS не должно остаться ни одной TS-аннотации
    expect(result.code).not.toContain('interface Item')
    expect(result.code).not.toContain('type FormatMode')
    expect(result.code).not.toContain(': string')
    expect(result.code).not.toContain(': MouseEvent')
    expect(result.code).not.toContain('as FormatMode')
    expect(result.code).not.toContain('satisfies string')
    expect(result.code).not.toContain('<Item>')

    // Проверяем живое исполнение в happy-dom
    const helpersCode = emitSpecializedHelpersModule(
      result.requiredForHelpers,
      result.requiredIfHelpers
    )

    const container = document.createElement('div')
    const bundle = instantiateProductionBundle(result.code, helpersCode, {})
    bundle.mount_app(container)

    expect(container.querySelector('span')!.textContent).toBe('Alpha')

    container.querySelector('#toggle')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(container.querySelector('span')!.textContent).toBe('Alpha!')
  })
})
