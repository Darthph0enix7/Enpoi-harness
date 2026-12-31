/**
 * Register the folder the stick was started in, so a new chat can begin
 * without choosing a folder first.
 * @module @deepseek-ai/dsh-usb/start-workspace
 */

/** The part of the workspace registry this module uses. */
interface WorkspaceRegistryLike {
  create: (path: string) => Promise<unknown>
}

/** The part of the host context this module uses. */
interface HostContextLike {
  inject: (services: string[], callback: (ctx: { workspaceRegistry: WorkspaceRegistryLike }) => void) => unknown
}

/**
 * Register `folder` once the workspace registry is mounted. Registering an
 * already known folder changes nothing. A failure only costs the shortcut: the
 * page then asks for a folder.
 * @param ctx - host context of this run.
 * @param folder - absolute folder the harness works in.
 * @param report - receives the failure text.
 */
export function registerStartWorkspace(ctx: HostContextLike, folder: string, report: (text: string) => void): void {
  ctx.inject(['workspaceRegistry'], ({ workspaceRegistry }) => {
    workspaceRegistry.create(folder).catch((error: unknown) => {
      report(`Enpoi stick: the start folder is not preselected: ${error instanceof Error ? error.message : String(error)}\n`)
    })
  })
}
