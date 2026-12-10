/** Attribution above a user message authored by another device's agent. */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { UserBeforeOwnerProps } from '../contract/slots.ts'
import css from './ParticipantAttribution.module.css'

/** The durable peer participant on a user message, when the source names one. */
function peerDevice(source: unknown): string | undefined {
  if (typeof source !== 'object' || source === null) return undefined
  const participant = (source as { readonly participant?: unknown }).participant
  if (typeof participant !== 'object' || participant === null) return undefined
  const record = participant as { readonly kind?: unknown; readonly name?: unknown; readonly device?: unknown; readonly label?: unknown }
  if (record.kind !== 'peer') return undefined
  // The Host stamps the pair-store alias as `label`; older records only carry
  // the caller's name or a raw device id, so fall back in that order and
  // never render a full peer UUID.
  if (typeof record.label === 'string' && record.label !== '') return record.label
  if (typeof record.name === 'string' && record.name !== '') return record.name
  if (typeof record.device === 'string' && record.device !== '') return record.device.slice(0, 8)
  return undefined
}

/**
 * Render `from <device> agent` above one attributed user message.
 * @param props - durable message source, row kind, and locale seat.
 * @returns the compact attribution line, or null for a non-peer row.
 */
export function ParticipantAttribution(
  props: PropsRuntime<'conversation.chat.user.before'> & PropsLocale<'chat'>,
) {
  if (props.kind !== 'user') return null
  const device = peerDevice(props.source)
  if (device === undefined) return null
  return <div className={css.attribution}>{props.t('message.peerAttribution', { device })}</div>
}

/** Elect this entry only for a user row whose source names a peer participant. */
export function selectParticipantAttribution(
  owner: UserBeforeOwnerProps,
): string | null {
  return owner.kind === 'user' && peerDevice(owner.source) !== undefined ? 'peer' : null
}
