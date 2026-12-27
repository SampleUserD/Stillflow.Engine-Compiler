import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import dts from 'vite-plugin-dts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  plugins: [
    dts({
      include: ['src'],
      entryRoot: 'src',
      outDirs: ['dist'],
      insertTypesEntry: true,
    }),
  ],
  build: {
    target: 'esnext',
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    minify: false,
    lib: {
      entry: {
        index: path.resolve(__dirname, 'src/phases/index.ts'),
        'vite-plugin': path.resolve(__dirname, 'src/vite-plugin.ts'),
        'jsx-runtime': path.resolve(__dirname, 'src/jsx-runtime.ts')
      },
      formats: ['es'],
      fileName: (_, entryName) => `${entryName}.js`,
    },
    rollupOptions: {
      external: [
        '@babel/core',
        'vite',
        /^node:/,
      ],
    },
  },
})
