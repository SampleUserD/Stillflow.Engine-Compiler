import { type types } from '@babel/core'
import { GraphNode } from '@/core/graph'

export interface HirModuleProps {
  readonly path: string
  readonly isEntry: boolean
  readonly status: 'pending' | 'parsed'
  readonly ast?: types.File
}

export interface HirImportProps {
  readonly source: string
  readonly importedName: string
  readonly localName: string
  readonly status: 'unresolved' | 'internal' | 'external'
  readonly specifier?: string
  readonly hops: number // Счетчик шагов по реэкспортам (защита от циклов export * / reexport)
}

export interface HirExportProps {
  readonly kind: 'export' | 'reexport' | 'star-reexport'
  readonly source?: string
  readonly localName?: string
  readonly exportedName?: string
}

export type HirModuleNode = GraphNode<'hir.Module', HirModuleProps>
export type HirImportNode = GraphNode<'hir.Import', HirImportProps>
export type HirExportNode = GraphNode<'hir.Export', HirExportProps>
