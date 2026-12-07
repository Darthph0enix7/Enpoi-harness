/** Installed release version in General Settings for Web and Desktop. */
import { useEffect, useState } from 'react'
import { readClientReleaseIdentity, subscribeClientReleaseIdentity } from '@deepseek-ai/dsh-client-store'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './CurrentVersionRow.module.css'

/** The build stamp, used when the Host has not answered `updateCheck.status` yet. */
function buildVersion(): string | undefined {
  return process.env.DSH_CLIENT_VERSION
}

function currentRelease(): string | undefined {
  return readClientReleaseIdentity()?.version ?? buildVersion()
}

/**
 * Render the running Host release, not just the bundle's build stamp: the
 * update controller publishes the installer's version to the shared release
 * identity, so this row and the update dialog / `dsh --version` cannot
 * disagree. Partial builds with no metadata at all omit the row.
 * @param props - runtime share and localized copy.
 * @returns the current release label, or nothing when no version is known.
 */
export function CurrentVersionRow({ t }: PropsRuntime<'settings.general.item'> & PropsLocale<'settings'>) {
  const [version, setVersion] = useState<string | undefined>(currentRelease)
  useEffect(() => {
    const sync = (): void => { setVersion(currentRelease()) }
    sync()
    return subscribeClientReleaseIdentity(sync)
  }, [])
  if (version === undefined || version === '') return null
  return <div className={css.row}>{t('general.currentVersion', { version })}</div>
}
