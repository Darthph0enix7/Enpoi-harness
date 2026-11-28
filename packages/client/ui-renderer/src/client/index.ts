/**
 * Browser UI renderer. It installs the slot renderer after its Cordis
 * dependencies activate and exposes the mount operation used by the web boot
 * kernel after the complete client roster settles.
 */
import { createElement, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { createSlotRenderer } from './scoped-slots.tsx'
import { RootErrorBoundary } from './root-boundary.tsx'
import { SlotRegistry } from './registry.ts'
import { UiRenderer } from './renderer.ts'
import type { OwnerOf, SlotMap } from '@deepseek-ai/dsh-client-ui-slots'

export { SlotRegistry } from './registry.ts'
export type { RootOwnerProps } from './registry.ts'

export type {
  ChainRenderOpts, HostObservable, RenderOpts, SnapshotSelectorHook, SlotRenderer,
  ScopedStandardSourceBinding, SlotRendererHost, SlotScopeAdapter,
  StandardSourceBinding, StoreInstanceLike,
} from '@deepseek-ai/dsh-client-ui-slots'

/** Mount operation exposed to the framework-free boot kernel. */
export interface UiRendererService {
  /**
   * Mount the assembled application into the supplied element.
   * @param container - Application mount point.
   * @returns Disposer that unmounts the React root.
   */
  mount: (container: HTMLElement) => () => void
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * An ordinary Slot declaration or entry registration set changed. Factory
     * definitions publish through `subscribeFactory()` instead.
     * @mode emit
     * @param key - mutated SlotMap key.
     */
    'slots/changed'(key: string): void
  }
  interface Context {
    /** Renderer-owned UI composition registry. */
    slots: SlotRegistry
    /** Mount face provided after the UI renderer activates. */
    uiRenderer: UiRendererService
  }
}

/** Services required before application assembly. */
export const inject: string[] = ['modules']

interface BootSnapshot {
  className: string
  html: string
}

/** Render the application factory inside React so its failures land in the boundary. */
function Application(props: { app: () => ReactNode }): ReactNode {
  return props.app()
}

/** The visible residue of a fatal render crash: the boot surface that mounted it. */
function mountFallback(boot: BootSnapshot | undefined): ReactNode {
  if (boot === undefined) return createElement('div', { 'data-dsh-fatal-fallback': '' })
  return createElement('div', {
    className: boot.className,
    'data-dsh-boot': '',
    dangerouslySetInnerHTML: { __html: boot.html },
  })
}

/**
 * Install the slot renderer and provide the application mount face.
 * @param ctx - Plugin context.
 */
export function apply(ctx: Context): void {
  const slots = new SlotRegistry(ctx)
  slots.install(createSlotRenderer())
  let activeBootSnapshot: BootSnapshot | undefined
  const wrappedSlots = Object.create(slots) as SlotRegistry
  const wrappedRenderSlot: SlotRegistry['renderSlot'] = <K extends keyof SlotMap & string>(
    key: K,
    owner: OwnerOf<K>,
  ) => {
    if (key === 'root') {
      return createElement(
        RootErrorBoundary,
        { fallback: mountFallback(activeBootSnapshot) },
        createElement(Application, { app: () => slots.renderSlot(key, owner) }),
      )
    }
    return slots.renderSlot(key, owner)
  }
  wrappedSlots.renderSlot = wrappedRenderSlot
  const wrappedCtx = Object.create(ctx, { slots: { value: wrappedSlots } }) as Context
  const renderer = new UiRenderer(wrappedCtx)
  let pendingCancel: (() => void) | undefined
  let disposed = false
  const service: UiRendererService = {
    mount: (container: HTMLElement): (() => void) => {
      if (disposed) return renderer.mount(container)
      if (pendingCancel !== undefined) throw new Error('renderer: application is already mounted')
      const boot = container.querySelector<HTMLElement>(':scope > [data-dsh-boot]')
      activeBootSnapshot = boot === null ? undefined : { className: boot.className, html: boot.innerHTML }
      if (slots.entries('root').length > 0) {
        try {
          const innerUnmount = renderer.mount(container)
          return () => {
            innerUnmount()
            activeBootSnapshot = undefined
          }
        } catch (error) {
          activeBootSnapshot = undefined
          throw error
        }
      }
      // Renderer replacement (a rebuilt-entry reload) remounts through a fresh
      // SlotRegistry while the shell's 'root' registration is still being
      // re-applied by its own fiber: rendering now would trip the renderSlot
      // boot-order guard inside React and unmount the whole application. Wait
      // for the declaration instead; the first boot has it registered already.
      let innerUnmount: (() => void) | undefined
      let unmounted = false
      const unsubscribe = slots.subscribe('root', () => {
        if (unmounted || disposed || slots.entries('root').length === 0) return
        unsubscribe()
        if (pendingCancel === cancelPending) pendingCancel = undefined
        innerUnmount = renderer.mount(container)
      })
      const cancelPending = (): void => {
        unsubscribe()
        if (pendingCancel === cancelPending) pendingCancel = undefined
      }
      pendingCancel = cancelPending
      return () => {
        unmounted = true
        cancelPending()
        innerUnmount?.()
        activeBootSnapshot = undefined
      }
    },
  }
  ctx.effect(function* () {
    yield ctx.effect(() => () => {
      disposed = true
      pendingCancel?.()
      renderer.dispose()
      activeBootSnapshot = undefined
    }, 'ui-renderer: application lifetime')
    yield ctx.reflect.provide('uiRenderer', service)
  }, 'ui-renderer: service lifetime')
}
