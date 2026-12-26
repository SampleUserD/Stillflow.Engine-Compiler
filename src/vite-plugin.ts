import fs from 'node:fs/promises'
import path from 'node:path'
import type { Plugin, ViteDevServer } from 'vite'
import {
  compileProject,
  DEFAULT_DOM_MIR_PLUGINS,
  TargetDefinition,
} from './phases/index'
import { ModuleResolverEnv } from './phases/01-module-graph'
import { emitSpecializedHelpersModule } from './phases/05-codegen/emit-helpers'
import { CodegenPlugin } from './phases/05-codegen/emit-soa'
import { DEFAULT_DOM_CODEGEN_PLUGINS } from '@/phases/05-codegen/dom-plugin'

export interface StillflowVitePluginOptions {
  /** Расширения файлов для компиляции Stillflow (по умолчанию ['.sf.tsx', '.sf.ts']) */
  readonly extensions?: readonly string[]
  /** Плагины кодогенерации для DOM-таргета */
  readonly domCodegenPlugins?: readonly CodegenPlugin[]
  /** Дополнительные таргеты (например, canvas / ssr) */
  readonly targets?: ReadonlyMap<string, TargetDefinition>
  /** Имя пакета рантайма (по умолчанию '@stillflow/engine') */
  readonly runtimePkg?: string
}

const VIRTUAL_HELPERS_ID = 'stillflow:helpers'
const RESOLVED_VIRTUAL_HELPERS_ID = '\0stillflow:helpers'

export function stillflowPlugin(options: StillflowVitePluginOptions): Plugin {
  const extensions = options.extensions ?? ['.sf.tsx', '.sf.ts']
  const runtimePkg = options.runtimePkg ?? '@stillflow/engine'

  // Накопленные флаги специализированных хелперов по всему проекту
  const allForHelpers = new Set<number>()
  const allIfHelpers = new Set<number>()
  let moduleUidCounter = 0
  let server: ViteDevServer | null = null

  const defaultTarget: TargetDefinition = {
    targetId: 'dom',
    runtimePkg,
    helpersPkg: VIRTUAL_HELPERS_ID,
    mirPlugins: DEFAULT_DOM_MIR_PLUGINS,
    codegenPlugins: options.domCodegenPlugins ?? DEFAULT_DOM_CODEGEN_PLUGINS,
  }

  return {
    name: 'vite-plugin-stillflow',
    enforce: 'pre',

    configureServer(_server) {
      server = _server
    },

    resolveId(id) {
      if (id === VIRTUAL_HELPERS_ID) {
        return RESOLVED_VIRTUAL_HELPERS_ID
      }

      return null
    },

    load(id) {
      if (id === RESOLVED_VIRTUAL_HELPERS_ID) {
        return emitSpecializedHelpersModule(allForHelpers, allIfHelpers)
      }

      return null
    },

    async transform(code, id) {
      const cleanId = id.split('?')[0]

      if (!extensions.some((ext) => cleanId.endsWith(ext))) {
        return null
      }

      const watchedFiles = new Set<string>()

      type Resolver = typeof this.resolve

      const env: ModuleResolverEnv = {
        async readFile(filePath) {
          watchedFiles.add(filePath)
          if (filePath === cleanId) return code
          return fs.readFile(filePath, 'utf-8')
        },
        async resolve(specifier, importer) {
          const resolved = await this.viteResolve?.(specifier, importer)

          if (resolved && !resolved.external && !resolved.id.includes('node_modules')) {
            return { kind: 'internal', path: resolved.id.split('?')[0] }
          }

          if (specifier.startsWith('.')) {
            const abs = path.resolve(path.dirname(importer), specifier)
            for (const ext of ['', '.sf.tsx', '.sf.ts', '.tsx', '.ts', '/index.sf.tsx', '/index.tsx']) {
              const candidate = `${abs}${ext}`
              try {
                await fs.access(candidate)
                return { kind: 'internal', path: candidate }
              } catch {
                // пробуем следующее расширение
              }
            }
          }

          return { kind: 'external', specifier }
        },
      } as ModuleResolverEnv & { viteResolve?: Resolver }

        ; (env as any).viteResolve = this.resolve.bind(this)

      const result = await compileProject({
        entryPath: cleanId,
        env,
        uid: moduleUidCounter++,
        defaultTarget,
        targets: options.targets,
      })

      // Регистрируем зависимости в графе отслеживания Vite для HMR
      for (const depFile of watchedFiles) {
        if (depFile !== cleanId) {
          this.addWatchFile(depFile)
        }
      }

      // Собираем запрошенные специализированные хелперы для виртуального модуля
      let helpersChanged = false

      for (const f of result.requiredForHelpers) {
        if (!allForHelpers.has(f)) {
          allForHelpers.add(f)
          helpersChanged = true
        }
      }

      for (const f of result.requiredIfHelpers) {
        if (!allIfHelpers.has(f)) {
          allIfHelpers.add(f)
          helpersChanged = true
        }
      }

      // При dev-сборке инвалидируем виртуальный модуль stillflow:helpers, если появились новые флаги
      if (helpersChanged && server) {
        const mod = server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_HELPERS_ID)

        if (mod) {
          server.moduleGraph.invalidateModule(mod)
        }
      }

      return {
        code: result.code,
        map: null,
      }
    },
  }
}
