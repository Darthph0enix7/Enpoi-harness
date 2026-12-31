/**
 * Map owner-side records and events to the safe views returned by the Remote
 * namespace and forwarded to the browser.
 *
 * @module @deepseek-ai/dsh-api-stick-access/remote-view
 */

import type { GrantPc, SignedGrant } from './grant.ts'
import type { PendingAccessRequest, StickAccessEvent, StickRecord } from './owner.ts'
import type {
  GrantView,
  PendingRequestView,
  StickAccessEventView,
  StickView,
} from './remote-types.ts'

/**
 * Strip keys from a stick record.
 * @param stick - stored stick record.
 * @returns the safe stick view.
 */
export function toStickView(stick: StickRecord): StickView {
  return {
    deviceId: stick.deviceId,
    name: stick.name,
    fingerprint: stick.fingerprint,
    addedAt: stick.addedAt,
  }
}

/**
 * Copy a pending request view.
 * @param request - pending request.
 * @returns the safe pending view.
 */
export function toPendingView(request: PendingAccessRequest): PendingRequestView {
  return {
    stickId: request.stickId,
    stickName: request.stickName,
    pcName: request.pcName,
    system: request.system,
    user: request.user,
    machineId: request.machineId,
    ...(request.machineIdError === undefined ? {} : { machineIdError: request.machineIdError }),
    softwareVersion: request.softwareVersion,
    code: request.code,
    requestedAt: request.requestedAt,
    linkId: request.linkId,
  }
}

/**
 * Strip the signature from a grant and add the stick name and safe target state.
 * @param grant - signed grant.
 * @param stickName - display name of the stick.
 * @param pc - what the PC reported about itself, when stored.
 * @param target - safe call target state for the stick, when known.
 * @returns the safe grant view.
 */
export function toGrantView(
  grant: SignedGrant,
  stickName: string,
  pc?: GrantPc,
  target?: { readonly online: boolean; readonly name: string },
): GrantView {
  return {
    grantId: grant.grantId,
    stickId: grant.stickId,
    stickName,
    ...pc === undefined ? {} : { pcName: pc.pcName, system: pc.system, user: pc.user },
    machineId: grant.machineId,
    ownerDeviceId: grant.ownerDeviceId,
    scope: grant.scope,
    devices: [...grant.devices],
    models: [...grant.models],
    issuedAt: grant.issuedAt,
    expiresAt: grant.expiresAt,
    online: target?.online ?? false,
    targetName: target?.name ?? stickName,
  }
}

/**
 * Map one owner event to its safe forwarded view.
 * @param event - owner-side event.
 * @param stickName - display name lookup for a grant's stick.
 * @param pcOf - display details lookup for a grant.
 * @param targetOf - safe call target state lookup for a stick.
 * @returns the safe event.
 */
export function toEventView(
  event: StickAccessEvent,
  stickName: (stickId: string) => string,
  pcOf: (grantId: string) => GrantPc | undefined = () => undefined,
  targetOf: (stickId: string) => { readonly online: boolean; readonly name: string } | undefined = () => undefined,
): StickAccessEventView {
  switch (event.type) {
    case 'stick-registered':
      return { type: 'stick-registered', stick: toStickView(event.stick) }
    case 'stick-blocked':
      return { type: 'stick-blocked', stickId: event.stickId }
    case 'request':
      return { type: 'request', request: toPendingView(event.request) }
    case 'request-ended':
      return { type: 'request-ended', stickId: event.stickId }
    case 'approved':
      return {
        type: 'approved',
        grant: toGrantView(event.grant, stickName(event.grant.stickId), pcOf(event.grant.grantId), targetOf(event.grant.stickId)),
      }
    case 'refused':
      return { type: 'refused', stickId: event.stickId }
    case 'revoked':
      return {
        type: 'revoked',
        grant: toGrantView(event.grant, stickName(event.grant.stickId), pcOf(event.grant.grantId), targetOf(event.grant.stickId)),
        reason: event.reason,
      }
    case 'grant-expired':
      return {
        type: 'grant-expired',
        grant: toGrantView(event.grant, stickName(event.grant.stickId), pcOf(event.grant.grantId), targetOf(event.grant.stickId)),
      }
    case 'target-state':
      return { type: 'target-state', stickId: event.stickId, online: event.online, targetName: event.targetName }
    case 'relay-state':
      return { type: 'relay-state', running: event.running }
    case 'enrol-reused':
      return { type: 'enrol-reused', message: event.message }
    case 'enrol-refused':
      return { type: 'enrol-refused', message: event.message }
  }
}
