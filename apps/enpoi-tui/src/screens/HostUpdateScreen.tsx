/**
 * Host update screen (`/update` against an Enpoi Host).
 *
 * A read-mostly screen over the same `updateCheck` Remote the Web update
 * dialog uses: the current/channel pair, the newest release and its notes,
 * and the one two-phase run (prepare → restart to update) with its progress,
 * failure reason and log tail. Actions are explicit and single-flight on the
 * Host; nothing is downloaded or applied without the operator pressing the
 * matching key.
 *
 * The Host owns the catalog check and the update process, so this screen only
 * polls (`status` every few seconds, `run` while a run is live) and relays
 * actions. Esc returns to the conversation.
 *
 * @module screens/HostUpdateScreen
 */

import React from 'react'
import { Box, Text, useInput, useTerminalSize } from '../ui.js'
import { t } from '../i18n.js'
import { Pane } from '../components/design-system/Pane.js'
import { HintLine } from '../components/design-system/HintLine.js'
import { Divider } from '../components/design-system/Divider.js'
import {
  applyHostUpdate,
  cancelHostUpdate,
  checkHostUpdate,
  clearStaleHostUpdate,
  dismissHostUpdate,
  isHostUpdateExecuting,
  readHostUpdateRun,
  readHostUpdateStatus,
  startHostUpdate,
  type HostUpdateRun,
  type HostUpdateStatus,
} from '../adapter/enpoi-updates.js'

/** Poll cadence while the screen is open (the Host does the real work). */
const POLL_MS = 3_000

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function stateLabel(status: HostUpdateStatus | undefined): string {
  const version = status?.current?.version ?? '?'
  const channel = status?.current?.channel ?? 'stable'
  const current = t('host-update-current', { version, channel })
  switch (status?.state) {
    case 'available':
      return `${current} · ${t('host-update-available', { version: status.latest?.version ?? '?' })}`
    case 'dismissed':
      return `${current} · ${t('host-update-dismissed', { version: status.latest?.version ?? '?' })}`
    case 'current':
      return `${current} · ${t('host-update-current-state')}`
    case 'unknown':
    default:
      return `${current} · ${t('host-update-unknown')}`
  }
}

function phaseLabel(run: HostUpdateRun | null): string | undefined {
  if (run === null) return undefined
  const step = run.step ?? 0
  const steps = run.steps ?? 0
  const phase = run.phase ?? 'starting'
  if (phase === 'success') return t('host-update-done', { version: run.target ?? '?' })
  if (phase === 'failed' || phase === 'rolledback') {
    return t('host-update-failed', { reason: run.reason ?? run.lastLine ?? phase })
  }
  if (phase === 'prepared') return t('host-update-staged', { version: run.target ?? '?' })
  return t('host-update-run', { phase, step, steps })
}

export function HostUpdateScreen({ onClose }: { readonly onClose: () => void }): React.ReactNode {
  const { rows } = useTerminalSize()
  const [status, setStatus] = React.useState<HostUpdateStatus | undefined>(undefined)
  const [run, setRun] = React.useState<HostUpdateRun | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | undefined>(undefined)
  const [offset, setOffset] = React.useState(0)
  const mountedRef = React.useRef(true)
  const busyRef = React.useRef(false)
  // An action failure (a refused cancel, a failed apply) must stay visible;
  // a polling failure (the Host restarting mid-update) must clear itself once
  // the Host answers again, or the screen keeps a stale error over the final
  // result after the service comes back.
  const actionErrorRef = React.useRef(false)
  React.useEffect(() => () => { mountedRef.current = false }, [])

  const load = React.useCallback(async (): Promise<void> => {
    try {
      const [nextStatus, nextRun] = await Promise.all([readHostUpdateStatus(), readHostUpdateRun()])
      if (!mountedRef.current) return
      setStatus(nextStatus)
      setRun(nextRun)
      if (!actionErrorRef.current) setError(undefined)
    } catch (failure) {
      if (!mountedRef.current) return
      if (!actionErrorRef.current) setError(errorMessage(failure))
    }
  }, [])

  React.useEffect(() => {
    void load()
    const timer = setInterval(() => { void load() }, POLL_MS)
    return () => { clearInterval(timer) }
  }, [load])

  const act = (name: string, operation: () => Promise<void>): void => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    actionErrorRef.current = false
    setError(undefined)
    void operation()
      .catch((failure: unknown) => {
        if (!mountedRef.current) return
        actionErrorRef.current = true
        setError(`${name}: ${errorMessage(failure)}`)
      })
      .finally(() => {
        if (!mountedRef.current) return
        busyRef.current = false
        setBusy(false)
      })
  }

  const check = (): void => act(t('host-update-action-check'), async () => {
    const next = await checkHostUpdate()
    if (mountedRef.current) setStatus(next)
  })

  const prepare = (): void => act(t('host-update-action-update'), async () => {
    const next = await startHostUpdate()
    if (mountedRef.current) setRun(next)
  })

  const apply = (): void => act(t('host-update-action-apply'), async () => {
    const next = await applyHostUpdate()
    if (mountedRef.current) setRun(next)
  })

  const skip = (): void => act(t('host-update-action-skip'), async () => {
    const version = status?.latest?.version
    if (version === undefined) return
    const next = await dismissHostUpdate(version)
    if (mountedRef.current) setStatus(next)
  })

  const retry = (): void => act(t('host-update-action-retry'), async () => {
    const healed = await clearStaleHostUpdate()
    if (!mountedRef.current) return
    setRun(healed)
    if (healed?.staged === true) {
      const applied = await applyHostUpdate()
      if (mountedRef.current) setRun(applied)
      return
    }
    const started = await startHostUpdate()
    if (mountedRef.current) setRun(started)
  })

  const cancel = (): void => act(t('host-update-action-cancel'), async () => {
    const outcome = await cancelHostUpdate()
    if (!mountedRef.current) return
    if (outcome.message !== undefined && outcome.status === 'refused') setError(outcome.message)
    if (outcome.record !== undefined) setRun(outcome.record)
  })

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === 'c')) {
      onClose()
      return
    }
    if (key.upArrow) { setOffset(value => Math.max(0, value - 1)); return }
    if (key.downArrow) { setOffset(value => value + 1); return }
    if (key.pageUp) { setOffset(value => Math.max(0, value - 10)); return }
    if (key.pageDown) { setOffset(value => value + 10); return }
    if (input === 'c' || input === 'C') { check(); return }
    if (input === 'u' || input === 'U') { prepare(); return }
    if (input === 'a' || input === 'A') { apply(); return }
    if (input === 's' || input === 'S') { skip(); return }
    if (input === 'r' || input === 'R') { retry(); return }
    if (input === 'x' || input === 'X') { cancel(); return }
  }, { isActive: true })

  const notes = status?.latest?.notes ?? []
  const budget = Math.max(rows - 14, 3)
  const maxOffset = Math.max(0, notes.length - budget)
  const shown = notes.slice(Math.min(offset, maxOffset), Math.min(offset, maxOffset) + budget)
  const executing = isHostUpdateExecuting(run)
  const available = status?.state === 'available' || status?.state === 'dismissed'
  const prepared = run?.rung === 'two-phase' && run.phase === 'prepared'
  const failed = run !== null && run.result !== null && run.result !== 'success'

  return (
    <Pane color="permission">
      <Box flexDirection="column">
        <Text color="remember" bold>{t('host-update-title')}</Text>
        <Text dimColor>{stateLabel(status)}</Text>
        {busy && <Text color="inactiveShimmer">{t('host-update-busy')}</Text>}
        {executing && run !== null && (
          <Text color="suggestion">{`${phaseLabel(run) ?? ''}${run.lastLine === undefined || run.lastLine === '' ? '' : ` · ${run.lastLine}`}`}</Text>
        )}
        {prepared && <Text color="success">{phaseLabel(run)}</Text>}
        {prepared && <Text color="warning">{t('host-update-turn-warning')}</Text>}
        {failed && <Text color="error">{phaseLabel(run)}</Text>}
        {!executing && !prepared && !failed && run !== null && run.phase === 'success' && (
          <Text color="success">{phaseLabel(run)}</Text>
        )}
        {error !== undefined && <Text color="error">{error}</Text>}
        <Box marginTop={1} flexDirection="column">
          <Text bold>{t('host-update-notes')}</Text>
          <Divider />
          {shown.length === 0
            ? <Text dimColor>{t('host-update-no-notes')}</Text>
            : shown.map((note, index) => <Text key={`${String(offset)}:${String(index)}`} wrap="truncate">{`• ${note}`}</Text>)}
          {notes.length > budget && (
            <Text dimColor>{`${String(Math.min(offset, maxOffset) + 1)}–${String(Math.min(offset, maxOffset) + shown.length)} / ${String(notes.length)}`}</Text>
          )}
        </Box>
        {failed && run !== null && (run.logTail?.length ?? 0) > 0 && (
          <Box marginTop={1} flexDirection="column">
            <Text dimColor>{t('host-update-log')}</Text>
            {(run.logTail ?? []).slice(-6).map((line, index) => (
              <Text key={`log:${String(index)}`} dimColor wrap="truncate">{line}</Text>
            ))}
          </Box>
        )}
        <Box marginTop={1}>
          <Text color={available ? 'suggestion' : 'inactiveShimmer'}>
            {`u ${t('host-update-action-update')}`}
          </Text>
          <Text>{'   '}</Text>
          <Text color={prepared ? 'success' : 'inactiveShimmer'}>{`a ${t('host-update-action-apply')}`}</Text>
          <Text>{'   '}</Text>
          <Text color="inactiveShimmer">{`c ${t('host-update-action-check')}`}</Text>
          {available && <><Text>{'   '}</Text><Text color="inactiveShimmer">{`s ${t('host-update-action-skip')}`}</Text></>}
          {executing && <><Text>{'   '}</Text><Text color="warning">{`x ${t('host-update-action-cancel')}`}</Text></>}
          {failed && <><Text>{'   '}</Text><Text color="warning">{`r ${t('host-update-action-retry')}`}</Text></>}
        </Box>
      </Box>
      <Text dimColor italic>
        <HintLine text={t('host-update-hint')} />
      </Text>
    </Pane>
  )
}
