/** Small Settings section: the default route for new side chats. */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from './locales.ts'
import css from './SideChatBody.module.css'

/** The settings face the section needs. */
export interface SideChatSettingsFace {
  describe(): Promise<
    | { ok: true; value: { namespaces: readonly { ns: string; value: unknown; revision: number }[] } }
    | { ok: false; error: { message: string } }
  >
  mutate(ns: string, ops: readonly { op: 'set'; path: readonly string[]; value: unknown }[], revision: number): Promise<{ ok: true; value: unknown } | { ok: false; error: { message: string } }>
}

/** Props for the side-chat settings section. */
export type SideChatSettingsProps = PropsRuntime<'settings.section'> & PropsLocale<'sidebarChat'> & { face: SideChatSettingsFace }

/**
 * Render the default-route field.
 * @param props - settings slot props, copy, and the settings face.
 * @returns the section body.
 */
export function SideChatSettings({ t, face }: SideChatSettingsProps): ReactNode {
  const [value, setValue] = useState('free')
  const [revision, setRevision] = useState(0)
  const [status, setStatus] = useState<'loading' | 'ready' | 'saving' | 'saved' | 'error'>('loading')
  const [error, setError] = useState('')
  const load = useCallback(async () => {
    const result = await face.describe()
    if (!result.ok) { setStatus('error'); setError(result.error.message); return }
    const row = result.value.namespaces.find(namespace => namespace.ns === 'side-chat')
    const raw = row?.value
    const route = raw !== null && typeof raw === 'object' && 'defaultRoute' in raw && typeof (raw as { defaultRoute?: unknown }).defaultRoute === 'string'
      ? (raw as { defaultRoute: string }).defaultRoute
      : 'free'
    setValue(route)
    setRevision(row?.revision ?? 0)
    setStatus('ready')
  }, [face])
  useEffect(() => { void load() }, [load])
  const save = useCallback(async () => {
    setStatus('saving')
    const result = await face.mutate('side-chat', [{ op: 'set', path: ['defaultRoute'], value: value.trim() === '' ? 'free' : value.trim() }], revision)
    if (!result.ok) { setStatus('error'); setError(result.error.message); return }
    setStatus('saved')
    await load()
  }, [face, load, revision, value])
  return (
    <div className={css.settingsSection} data-side-chat-settings>
      <h2 className={css.settingsTitle}>{t('settings.title')}</h2>
      <label className={css.settingsLabel} htmlFor="side-chat-default-route">{t('settings.label')}</label>
      <input
        id="side-chat-default-route"
        className={css.settingsInput}
        value={value}
        onChange={(event) => { setValue(event.target.value); setStatus('ready') }}
        placeholder="free"
        disabled={status === 'loading' || status === 'saving'}
        data-side-chat-default-route
      />
      <p className={css.settingsHint}>{t('settings.hint')}</p>
      <div className={css.settingsActions}>
        <Button size="sm" variant="primary" onClick={() => { void save() }} disabled={status === 'loading' || status === 'saving'} data-side-chat-settings-save>
          {t('settings.save')}
        </Button>
        {status === 'saved' && <span className={css.settingsSaved}>{t('settings.saved')}</span>}
        {status === 'error' && <span className={css.settingsError} role="alert">{t('settings.error', { message: error })}</span>}
      </div>
    </div>
  )
}
