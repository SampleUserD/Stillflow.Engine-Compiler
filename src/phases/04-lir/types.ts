import { GraphNodeId } from '@/core/graph'
import { SlotTargetKind } from '../03-mir/types'

export type RegId = number & { readonly brand: 'RegId' }
export type SubProgramKind = 'root' | 'function' | 'branch' | 'loop-item' | 'soa-driver' | 'dynamic' | 'target' | 'component'

export const enum ForFlags {
  NONE = 0,
  IS_EXCLUSIVE = 1 << 0,
  IS_SOA = 1 << 1,
  HAS_UNMOUNT = 1 << 2,
  HAS_PATCH_ALL = 1 << 3,
}

export const enum IfFlags {
  NONE = 0,
  IS_EXCLUSIVE = 1 << 0,
  HAS_UNMOUNT = 1 << 1,
}

export interface LirSubProgramProps {
  readonly kind: SubProgramKind
  readonly backend: string
  readonly needsBefore: boolean
  readonly registerCount: number
  readonly contextSymbolId: GraphNodeId
  readonly ownParams: readonly GraphNodeId[]
  readonly capturedParams: readonly GraphNodeId[]
}

export interface LirTemplateProps {
  readonly html: string
  /** Карта '0.1' -> количество детей у этого узла в шаблоне (для расчёта firstChild vs lastChild в NavTrie) */
  readonly siblingCounts: Readonly<Record<string, number>>
}

export interface LirExprProps {
  readonly code: string
}

export interface LirGuardDirtyProps {
  readonly mask: number
}

// --- Типизированные инструкции LIR (заменяют строковые коды из старого LIR) ---
export type LirMountInstruction =

  | { readonly op: 'CLONE_TEMPLATE'; readonly dst: RegId; readonly templateId: GraphNodeId; readonly parent: RegId | '$parent'; readonly append: boolean; readonly targets: ReadonlyArray<{ readonly dst: RegId; readonly path: readonly number[] }> }
  | { readonly op: 'CREATE_ELEMENT'; readonly dst: RegId; readonly tag: string; readonly parent: RegId | '$parent'; readonly append: boolean }
  | { readonly op: 'CREATE_TEXT'; readonly dst: RegId; readonly exprId: GraphNodeId; readonly parent: RegId | '$parent'; readonly append: boolean }
  | { readonly op: 'SET_TEXT'; readonly dst: RegId; readonly exprId: GraphNodeId }

  | { readonly op: 'SET_STATIC_ATTR'; readonly target: RegId; readonly name: string; readonly value: string | boolean }
  | { readonly op: 'SET_EXPR_ATTR'; readonly target: RegId; readonly targetKind: SlotTargetKind; readonly name: string; readonly exprId: GraphNodeId }

  | { readonly op: 'MOUNT_IF'; readonly stateReg: RegId; readonly parent: RegId | '$parent'; readonly flags: IfFlags; readonly branches: ReadonlyArray<{ readonly condExprId: GraphNodeId | null; readonly spId: GraphNodeId }> }
  | { readonly op: 'MOUNT_FOR'; readonly stateReg: RegId; readonly parent: RegId | '$parent'; readonly flags: ForFlags; readonly collectionExprId: GraphNodeId; readonly itemSpId: GraphNodeId }
  | { readonly op: 'MOUNT_DYNAMIC'; readonly stateReg: RegId; readonly parent: RegId | '$parent'; readonly exprId: GraphNodeId; readonly isExclusive: boolean }
  | { readonly op: 'MOUNT_SUBPROGRAM'; readonly stateReg: RegId; readonly spId: GraphNodeId; readonly parent: RegId | null }

  | {
    readonly op: 'MOUNT_CALL'
    readonly stateReg: RegId
    readonly parent: RegId | '$parent'
    readonly calleeSpId: GraphNodeId
    readonly argExprIds: readonly GraphNodeId[]
    readonly hasNextSibling: boolean
  }

export type LirPatchInstruction =
  | { readonly op: 'PATCH_ATTR'; readonly target: RegId; readonly targetKind: SlotTargetKind; readonly name: string; readonly exprId: GraphNodeId }
  | { readonly op: 'PATCH_TEXT'; readonly target: RegId; readonly exprId: GraphNodeId }

  | { readonly op: 'PATCH_IF'; readonly stateReg: RegId; readonly parent: RegId | '$parent'; readonly flags: IfFlags; readonly branches: ReadonlyArray<{ readonly condExprId: GraphNodeId | null; readonly spId: GraphNodeId }> }
  | { readonly op: 'PATCH_FOR'; readonly stateReg: RegId; readonly parent: RegId | '$parent'; readonly flags: ForFlags; readonly collectionExprId: GraphNodeId; readonly itemSpId: GraphNodeId }
  | { readonly op: 'PATCH_DYNAMIC'; readonly stateReg: RegId; readonly exprId: GraphNodeId; readonly isExclusive: boolean }
  | { readonly op: 'EXEC_PATCH'; readonly targetCtxId: GraphNodeId; readonly exprId: GraphNodeId; readonly mask: number }

  | {
    readonly op: 'PATCH_CALL'
    readonly stateReg: RegId
    readonly argExprIds: readonly GraphNodeId[]
  }

export type LirUnmountInstruction =
  | { readonly op: 'UNMOUNT_STATE'; readonly stateReg: RegId }
  | { readonly op: 'REMOVE_NODE'; readonly target: RegId }

export interface LirMountOpProps {
  readonly instruction: LirMountInstruction
}

export interface LirPatchOpProps {
  readonly mask: number
  readonly instruction: LirPatchInstruction
}

export interface LirUnmountOpProps {
  readonly instruction: LirUnmountInstruction
}

export type LirNodeMap = {
  'lir.SubProgram': LirSubProgramProps
  'lir.Template': LirTemplateProps
  'lir.Expr': LirExprProps
  'lir.GuardDirty': LirGuardDirtyProps
  'lir.MountOp': LirMountOpProps
  'lir.PatchOp': LirPatchOpProps
  'lir.UnmountOp': LirUnmountOpProps
}
