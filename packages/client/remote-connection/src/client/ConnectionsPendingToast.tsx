/** Global accept/deny notice for joins waiting on this device. */
import { useEffect } from 'react'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRuntime, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectionsPairsFace } from './connections-controller.ts'
import { shortFingerprint } from './connections-ui.ts'

type Props = PropsRuntime<'shell.overlay'> & InjectFace<ConnectionsPairsFace> & PropsLocale<'remoteConnection'>

/**
 * Surface the first pending join even when Settings is closed. The inline
 * banner on the Connections page carries the complete list.
 */
export function ConnectionsPendingToast({ t, usePairs, load, accept, deny }: Props) {
  const pending = usePairs(state => state.pending)
  const pageVisible = usePairs(state => state.pageVisible)
  useEffect(() => {
    load()
    const timer = setInterval(load, 30_000)
    return () => { clearInterval(timer) }
  }, [load])
  // The inline banner already carries the request while the page is open.
  if (pageVisible) return null
  const request = pending[0]
  if (request === undefined) return null
  return <Toast
    key={request.requestId}
    text={t('pendingWants', {
      name: request.deviceName,
      fingerprint: shortFingerprint(request.fingerprint),
    })}
    holdMs={120_000}
    actions={[
      { label: t('accept'), onClick: () => { accept(request.requestId) } },
      { prefix: ' · ', label: t('deny'), onClick: () => { deny(request.requestId) } },
    ]}
    onDone={() => {}}
  />
}
