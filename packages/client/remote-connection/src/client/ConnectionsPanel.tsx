/** The Connections page: this device's card above the upstream phone/browser login. */
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteConnectionContentProps } from './slots.ts'
import { ConnectionsDeviceCard } from './ConnectionsDeviceCard.tsx'
import { RemoteConnectionSection } from './RemoteConnectionSection.tsx'

/**
 * Compose the new device card with the existing QR/login/pairing panel, so
 * phones still have the browser login path inside Connections.
 * @param props - the shared section injection.
 * @returns the Connections page content.
 */
export function ConnectionsPanel(props: RemoteConnectionContentProps & PropsLocale<'remoteConnection'>) {
  return <>
    <ConnectionsDeviceCard {...props} />
    <RemoteConnectionSection {...props} />
  </>
}
