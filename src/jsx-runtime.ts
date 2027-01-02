declare global {
  const $root: unique symbol
  const $self: unique symbol

  function $define<T>(
    context: typeof $root | typeof $self,
    name: unknown,
    initialValue: T
  ): void

  function $(template: StillflowJSX.Element): void
}

/** Извлекает тип элемента из массива, FlushableCollection или GleeCollection */
export type InferItem<C> = C extends { readonly at: (index: any) => infer T }
  ? T
  : C extends readonly (infer T)[]
  ? T
  : unknown

export namespace StillflowJSX {
  export interface Element {
    readonly __stillflowElement?: true
  }

  export interface IntrinsicAttributes {
    key?: string | number
  }

  type AnyFunction = (...args: any[]) => any

  export type LibraryManagedAttributes<C, P> = C extends AnyFunction ? Record<string, any> : P

  export interface ElementChildrenAttribute {
    children: {}
  }

  export interface ForProps<C = any> {
    each: C
    as?: InferItem<C>
    index?: number
    key?: string | number
  }

  export interface IfProps {
    cond: unknown
  }

  export interface ElseProps { }

  export interface MountProps {
    node: unknown
  }

  export interface TargetProps {
    name: string
  }

  export type SfEventTuple<T = any> =
    | readonly [(data: T, event: Event) => unknown, T]
    | readonly [(...args: any[]) => unknown, ...any[]]

  export interface DomAttributes {
    [attrName: string]: any
    [sfEvent: `sf:${string}`]: SfEventTuple | ((...args: any[]) => unknown)
    [propAttr: `prop:${string}`]: unknown
  }

  export interface IntrinsicElements {
    [tagName: string]: DomAttributes
    for: ForProps & DomAttributes
    if: IfProps & DomAttributes
    elif: IfProps & DomAttributes
    else: ElseProps & DomAttributes
    mount: MountProps & DomAttributes
    target: TargetProps & DomAttributes
  }
}

export declare function jsx(type: any, props: any, key?: any): StillflowJSX.Element
export declare function jsxs(type: any, props: any, key?: any): StillflowJSX.Element
export declare function Fragment(props: { children?: any }): StillflowJSX.Element
export type { StillflowJSX as JSX }
