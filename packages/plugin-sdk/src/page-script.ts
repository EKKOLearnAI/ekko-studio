export type PluginPage = 'chat' | 'history'
export type PageTarget = 'activity' | 'reasoning' | 'tool'
export interface PageScriptDeclaration {
  protocol: 1
  pages: PluginPage[]
  targets: PageTarget[]
}
export interface PageScriptInfo {
  id: string
  version: string
  instance: string
  page: PluginPage
  targets: PageTarget[]
}
export interface PageNode {
  /** The live Studio element. Virtual rows can reuse it for a new handle. */
  element: HTMLElement
  handle: number
  kind: PageTarget
  /** User-visible presentation only, bounded to the last 4096 UTF-16 code units. */
  text: string
}
export interface PageSnapshot {
  type: 'snapshot'
  page: PluginPage
  revision: number
  items: PageNode[]
}
export interface TrustedPageContext {
  page: PluginPage
  sessionId: string
  signal: AbortSignal
  /** Register a newly created plugin node for host cleanup. */
  own<T extends Node>(node: T): T
  /** Initial and coalesced snapshots for the current page, disposed on abort. */
  subscribe(listener: (snapshot: PageSnapshot) => void): () => void
}
export interface TrustedPageModule {
  mountPage(root: HTMLElement, context: TrustedPageContext): void | (() => void)
}
