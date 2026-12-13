/** The W66 decider adapter forwards Jarvis asks and closes them on a local win. */
import { expect, it } from 'vitest'
import { makeJarvisDecider } from '../src/decider.ts'

function harness() {
  let resolveAnswer: (value: unknown) => void = () => {}
  const opened: string[] = []
  const closed: string[] = []
  const core = {
    hooks: {
      ask: (jobId: string, kind: string) => {
        opened.push(`${jobId}:${kind}`)
        return {
          askId: 'plugin-ask-1',
          answer: new Promise(resolve => { resolveAnswer = resolve }),
        }
      },
    },
    closeFromLocal: (askId: string, outcome: string) => { closed.push(`${askId}:${outcome}`); return true },
  }
  const executor = {
    tracks: (id: string | undefined) => id === 'sess-1' || id === 'child-1',
    jobForSession: (id: string | undefined) => id === 'sess-1' || id === 'child-1' ? { jobId: 'job-1' } : undefined,
  }
  const decider = makeJarvisDecider({
    executor: executor as never,
    core: core as never,
    workdir: '/jarvis-work',
    timeoutMs: 1000,
  })
  return { decider, opened, closed, resolveAnswer: (value: unknown) => resolveAnswer(value) }
}

it('matches Jarvis sessions and forwards an approval to the hub', async () => {
  const { decider, opened, resolveAnswer } = harness()
  expect(decider.match({ id: 'sess-1', tags: [] })).toBe(true)
  expect(decider.match({ id: 'child-1', tags: [] })).toBe(true)
  expect(decider.match({ id: 'other', tags: [] })).toBe(false)
  expect(decider.match({ id: 'other', tags: [], cwd: '/jarvis-work' })).toBe(true)
  const answer = decider.onAsk({ kind: 'approval', askId: 'decider-1', session: { id: 'sess-1', tags: [] }, toolName: 'calendar_write', reason: 'Write six events' })
  expect(opened).toEqual(['job-1:approval'])
  resolveAnswer('allow-once')
  expect(await answer).toEqual({ kind: 'approval', outcome: 'allow-once' })
})

it('forwards structured questions and maps the hub answer', async () => {
  const { decider, resolveAnswer } = harness()
  const answer = decider.onAsk({
    kind: 'question', askId: 'decider-2', session: { id: 'sess-1', tags: [] },
    questions: [{ id: 'courses', question: 'Which courses?', options: [{ label: 'Algorithms' }] }],
  })
  resolveAnswer({ answers: [{ id: 'courses', selected: ['Algorithms'] }] })
  expect(await answer).toEqual({ kind: 'question', answers: [{ id: 'courses', selected: ['Algorithms'] }] })
})

it('closes the hub ask when the local chain won', () => {
  const { decider, closed } = harness()
  const pending = decider.onAsk({ kind: 'approval', askId: 'decider-3', session: { id: 'sess-1', tags: [] }, toolName: 'bash' })
  void pending
  decider.onClosed?.({ askId: 'decider-3', kind: 'approval', by: 'local', outcome: 'allow-once' })
  expect(closed).toEqual(['plugin-ask-1:allow-once'])
})

it('abstains for an unknown session', async () => {
  const { decider, opened } = harness()
  expect(await decider.onAsk({ kind: 'approval', askId: 'decider-4', session: { id: 'other', tags: [] }, toolName: 'bash' })).toBeUndefined()
  expect(opened).toEqual([])
})
