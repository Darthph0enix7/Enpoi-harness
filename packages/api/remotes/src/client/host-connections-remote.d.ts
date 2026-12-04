/** Ambient declaration for the generated Connections Remote contribution (the browser build resolves the real module). */
declare module '@deepseek-ai/dsh-host-connections/remote' {
  import type { TypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol'
  const remote: TypertRemoteInfo<Record<string, never>>
  export default remote
}
