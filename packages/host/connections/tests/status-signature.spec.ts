/**
 * The status emitter must ignore the per-probe `updatedAt` stamp: a subscriber
 * that calls `status()` again would otherwise always see a "change" and
 * re-enter the probe (the R25 boot hang).
 */
import { describe, expect, it } from 'vitest'
import { statusSignature } from '../src/index.ts'
import type { ConnectionsStatus } from '@deepseek-ai/dsh-connections-contract/types'

function status(updatedAt: number, enabled = false): ConnectionsStatus {
  return {
    remote: { enabled, applied: enabled, restartRequired: false, restarting: false },
    listeners: [],
    lan: { addresses: [] },
    tailscale: { installed: false, running: false, loggedIn: false, ips: [], served: false },
    addresses: [],
    updatedAt,
  }
}

describe('statusSignature', () => {
  it('ignores updatedAt so a re-read does not look like a change', () => {
    expect(statusSignature(status(1))).toBe(statusSignature(status(2)))
  })
  it('still detects a real field change', () => {
    expect(statusSignature(status(1, false))).not.toBe(statusSignature(status(1, true)))
  })
})
