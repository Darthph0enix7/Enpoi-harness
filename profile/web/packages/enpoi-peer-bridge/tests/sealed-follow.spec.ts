/**
 * Bridge-side sealed `peer/follow` integrity.
 *
 * The host seals each mux item with the pair key (AAD binds pair+stream+seq).
 * These tests drive the receiving `PeerClient.followOnce` directly with a
 * scripted socket so the three failure modes that protect LAN follow are
 * proven from the caller side: a tampered tag, a replayed/out-of-order frame,
 * and a frame sent in the clear when sealing was negotiated must each surface
 * `peer/follow-integrity` instead of leaking or duplicating model output.
 */
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { seal, sealFollowFrame } from '@deepseek-ai/dsh-api-peer'
import { PeerClient, type PeerFollowFrame, type PeerWebSocket } from '../src/peer-client.ts'
import { FakeSocket, SNAPSHOT } from './helpers.ts'

const PAIR_ID = 'pair-rp'
const SEAL_KEY = randomBytes(32).toString('base64url')

/** A client that negotiates sealed follow and hands the scripted socket a sender. */
function sealedClient(
  onOpen: (socket: FakeSocket, streamId: string) => void,
): PeerClient {
  return new PeerClient({
    endpoint: 'https://host',
    device: 'caller',
    seal: { pairId: PAIR_ID, sealKey: SEAL_KEY },
    requireSealedFollow: true,
    maxReconnects: 0,
    // The client seals unary calls too when `seal` is set, so the handshake
    // response must come back as a sealed envelope, not a plain JSON body.
    fetch: (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname
      const body = {
        type: 'server-response',
        rpcId: 'x',
        result: {
          ok: true,
          value: {
            protocolVersion: 1,
            harnessVersion: 'host',
            schemaDigest: '',
            hostDevice: 'host',
            capabilities: ['sealed-follow'],
            pairings: [],
          },
        },
      }
      const envelope = seal(SEAL_KEY, JSON.stringify(body), `POST ${path} ${PAIR_ID} res`)
      return new Response(JSON.stringify(envelope), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch,
    webSocket: (): PeerWebSocket => new FakeSocket(onOpen),
  })
}

/** Seal one frame for the mux stream and emit it as an `item`. */
function emitSealed(
  socket: FakeSocket,
  streamId: string,
  seq: number,
  frame: PeerFollowFrame,
): ReturnType<typeof sealFollowFrame> {
  const sealed = sealFollowFrame({ pairId: PAIR_ID, sealKey: SEAL_KEY, streamId, seq, frame })
  socket.emit('message', { data: JSON.stringify({ streamId, type: 'item', value: sealed }) })
  return sealed
}

async function firstRejection(client: PeerClient): Promise<unknown> {
  try {
    for await (const _frame of client.followOnce(
      { target: { kind: 'alias', alias: 'scratch' } },
      AbortSignal.timeout(2_000),
    )) { /* drain until the integrity failure surfaces */ }
  } catch (error) {
    return error
  }
  throw new Error('follow completed without surfacing an integrity error')
}

describe('bridge sealed follow integrity', () => {
  it('rejects a tampered sealed frame with a tag failure', async () => {
    const client = sealedClient((socket, streamId) => {
      const sealed = sealFollowFrame({ pairId: PAIR_ID, sealKey: SEAL_KEY, streamId, seq: 1, frame: SNAPSHOT })
      // Flip the ciphertext: the GCM tag no longer authenticates the payload.
      const tampered = { ...sealed, envelope: { ...sealed.envelope, ciphertext: `${sealed.envelope.ciphertext.slice(0, -4)}AAAA` } }
      socket.emit('message', { data: JSON.stringify({ streamId, type: 'item', value: tampered }) })
    })
    await expect(firstRejection(client)).resolves.toMatchObject({
      code: 'peer/follow-integrity',
      details: { reason: 'tag' },
    })
  })

  it('rejects a replayed frame with a sequence failure even though the tag is authentic', async () => {
    const client = sealedClient((socket, streamId) => {
      emitSealed(socket, streamId, 1, SNAPSHOT)
      // Replay the exact authentic frame: seq must advance by one each time.
      emitSealed(socket, streamId, 1, SNAPSHOT)
    })
    await expect(firstRejection(client)).resolves.toMatchObject({
      code: 'peer/follow-integrity',
      details: { reason: 'sequence' },
    })
  })

  it('rejects an unsealed item when sealing was negotiated', async () => {
    const client = sealedClient((socket, streamId) => {
      socket.frame(streamId, SNAPSHOT)
    })
    await expect(firstRejection(client)).resolves.toMatchObject({
      code: 'peer/follow-integrity',
      details: { reason: 'missing-seal' },
    })
  })

  it('decrypts an authentic sealed frame and yields the original snapshot', async () => {
    const client = sealedClient((socket, streamId) => {
      emitSealed(socket, streamId, 1, SNAPSHOT)
      socket.end(streamId)
    })
    const controller = new AbortController()
    const frames: PeerFollowFrame[] = []
    for await (const frame of client.followOnce({ target: { kind: 'alias', alias: 'scratch' } }, controller.signal)) {
      frames.push(frame)
    }
    expect(frames).toEqual([SNAPSHOT])
  })
})
