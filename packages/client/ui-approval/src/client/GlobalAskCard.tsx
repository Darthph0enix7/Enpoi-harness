/**
 * App-shell pending-ask card. Every open window shows the same compact list of
 * approvals waiting outside any Session pane (a remote device's exec/fs-write
 * ask, or a forwarded peer ask); answering settles the shared waterfall, so the
 * first card clicked wins and the rest withdraw on the cancellation frame.
 */
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { GlobalAsk } from './global-ask.ts'
import css from './GlobalAskCard.module.css'

/** Overlay-injected facts and the answer callback. */
export interface GlobalAskInjected {
  hooks: {
    /** Pending asks, oldest first. */
    asks: HostObservable<readonly GlobalAsk[]>
  }
  /** Settle one ask; `allowed` is allow-once. */
  decide: (id: string, allowed: boolean) => void
}

/**
 * Render the frame-wide ask list.
 * @param props - live asks, answer callback, and copy.
 * @returns compact cards, or nothing when no ask is pending.
 */
export function GlobalAskCard(props: InjectFace<GlobalAskInjected> & PropsLocale<'approval'>) {
  const { useAsks, decide, t } = props
  const asks = useAsks(value => value)
  if (asks.length === 0) return null
  return (
    <div className={css.stack} role="region" aria-label={t('detail.aria')} data-global-ask="">
      {asks.map(ask => (
        <div className={css.card} key={ask.id} data-ask-id={ask.id}>
          <div className={css.strip}>
            <StateDot state="warning" />
            <span className={css.tool}>{ask.toolName}</span>
          </div>
          <div className={css.title}>{ask.title}</div>
          {ask.description !== undefined && ask.description !== ask.title
            && <p className={css.description}>{ask.description}</p>}
          <div className={css.actions}>
            <Button size="sm" variant="primary" onClick={() => { decide(ask.id, true) }}>{t('allowOnce')}</Button>
            <Button size="sm" variant="ghost" onClick={() => { decide(ask.id, false) }}>{t('reject')}</Button>
          </div>
        </div>
      ))}
    </div>
  )
}
