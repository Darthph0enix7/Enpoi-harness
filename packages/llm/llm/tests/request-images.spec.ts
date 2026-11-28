import { describe, expect, it, vi } from 'vitest'
import { AttachmentError, AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '../src/message.ts'
import {
  projectUnavailableRequestImages,
  readRequestImageVersions,
  unavailableAttachmentText,
} from '../src/request-images.ts'

function ref(seed: string): ImageAttachmentRef {
  return {
    attachmentId: AttachmentId(`sha256:${seed.repeat(64)}`),
    mediaType: 'image/png',
    bytes: 3,
    width: 1,
    height: 1,
  }
}

function version(value: ImageAttachmentRef): RequestImageAttachment {
  return {
    variantId: ImageVariantId(`sha256:${'b'.repeat(64)}`),
    attachment: value,
    data: Uint8Array.of(1, 2, 3),
    mediaType: value.mediaType,
    bytes: 3,
    width: value.width,
    height: value.height,
    depth: 'uchar',
    space: 'srgb',
    hasAlpha: true,
  }
}

const history = (entries: readonly ImageAttachmentRef[]) => [createUserMessage({
  source: { kind: 'user' },
  content: entries.map(attachment => ({ type: 'image' as const, attachment })),
})]

describe('request image degradation', () => {
  it('materialises available versions and names unavailable references', async () => {
    const available = ref('a')
    const missing = ref('c')
    const corrupt = ref('d')
    const read = vi.fn((value: ImageAttachmentRef) => {
      if (value.attachmentId === missing.attachmentId) {
        return Promise.reject(new AttachmentError('Attachment object is missing.', 'ATTACHMENT_NOT_FOUND'))
      }
      if (value.attachmentId === corrupt.attachmentId) {
        return Promise.reject(new AttachmentError('Stored attachment failed integrity verification.', 'ATTACHMENT_CORRUPT'))
      }
      return Promise.resolve(version(value))
    })

    const result = await readRequestImageVersions(history([available, missing, corrupt]), read)
    expect([...result.versions.keys()]).toEqual([available.attachmentId])
    expect(result.unavailable.map(entry => entry.reason)).toEqual(['missing', 'corrupt'])
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('replaces each unavailable occurrence with a deterministic placeholder and keeps the rest', () => {
    const available = ref('a')
    const missing = { ...ref('c'), name: 'shot.png' }
    const projected = projectUnavailableRequestImages(history([available, missing, available]), [
      { ref: missing, reason: 'missing' },
    ])

    expect(projected[0]?.content).toEqual([
      { type: 'image', attachment: available },
      { type: 'text', text: unavailableAttachmentText(missing) },
      { type: 'image', attachment: available },
    ])
    expect(unavailableAttachmentText(missing)).toBe(
      `[attachment ${missing.attachmentId} (shot.png) unavailable]`,
    )
  })

  it('retries an unreadable reference once before degrading it', async () => {
    const unreadable = ref('e')
    const read = vi.fn()
      .mockRejectedValueOnce(new AttachmentError('Unable to read image attachment.', 'ATTACHMENT_READ_FAILED'))
      .mockResolvedValueOnce(version(unreadable))

    const result = await readRequestImageVersions(history([unreadable]), read)
    expect(result.unavailable).toEqual([])
    expect(result.versions.get(unreadable.attachmentId)).toBeDefined()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('propagates cancellation and unclassified failures instead of degrading them', async () => {
    const aborted = ref('f')
    await expect(readRequestImageVersions(history([aborted]), () => (
      Promise.reject(new DOMException('aborted', 'AbortError'))
    ))).rejects.toMatchObject({ name: 'AbortError' })

    await expect(readRequestImageVersions(history([aborted]), () => (
      Promise.reject(new AttachmentError('cannot project', 'ATTACHMENT_PROJECTION_UNSUPPORTED'))
    ))).rejects.toMatchObject({ code: 'ATTACHMENT_PROJECTION_UNSUPPORTED' })
  })
})
