/** Load the package's xterm surfaces (sidebar body and bottom dock) in one deferred chunk. */
import { lazy, Suspense, type ReactNode } from 'react'
import type { TerminalBodyProps } from './terminal.tsx'
import type { TerminalDockProps } from './dock-contract.ts'

type SurfaceProps =
  | ({ readonly surface: 'body' } & TerminalBodyProps)
  | ({ readonly surface: 'dock' } & TerminalDockProps)

const LoadedSurface = lazy(async () => {
  const terminal = await import('./terminal.tsx')
  return {
    default: (props: SurfaceProps): ReactNode => props.surface === 'dock'
      ? <terminal.TerminalDock {...props} />
      : <terminal.TerminalBody {...props} />,
  }
})

/**
 * Suspend while the package-local terminal chunk arrives.
 * @param props - sidebar body props supplied by the pane slot.
 * @returns the deferred sidebar terminal renderer.
 */
export function LazyTerminalBody(props: TerminalBodyProps): ReactNode {
  return <Suspense fallback={null}><LoadedSurface {...props} surface="body" /></Suspense>
}

/**
 * Suspend while the package-local terminal chunk arrives.
 * @param props - dock props supplied by the shell overlay slot.
 * @returns the deferred dock renderer.
 */
export function LazyTerminalDock(props: TerminalDockProps): ReactNode {
  return <Suspense fallback={null}><LoadedSurface {...props} surface="dock" /></Suspense>
}
