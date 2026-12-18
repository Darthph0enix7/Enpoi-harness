/**
 * Model-facing settings surface: redacted reads, revision-fenced path writes
 * through `settings.mutate`, scope summary, and credential/secret refusals.
 */
import { describe, expect, it } from 'vitest'
import { registerSettingsTools, type SettingsNamespaceSnapshot, type SettingsPathOp } from '../src/settings-tools'

interface FakeNamespace {
  ns: string
  revision: number
  value: unknown
  secretPaths?: string[][]
}

function fakeSettings(initial: FakeNamespace[]) {
  const rows = new Map(initial.map(row => [row.ns, { ...row, value: structuredClone(row.value) }]))
  const mutateCalls: Array<{ ns: string; ops: readonly SettingsPathOp[]; expected?: number }> = []
  const describeOptions: unknown[] = []
  const snapshotOf = (row: FakeNamespace): SettingsNamespaceSnapshot => {
    const secrets = (row.secretPaths ?? []).map(path => ({ path, set: path.reduce<any>((node, key) => node?.[key], row.value) !== undefined }))
    return {
      ns: row.ns,
      revision: row.revision,
      applies: 'live',
      value: row.value,
      user: row.value,
      schema: { type: 'object' },
      secrets,
    } as unknown as SettingsNamespaceSnapshot
  }
  const service = {
    describe(options?: { redactSecrets?: boolean }) {
      describeOptions.push(options)
      return [...rows.values()].map(snapshotOf)
    },
    describeNamespace(ns: string, options?: { redactSecrets?: boolean }) {
      describeOptions.push(options)
      const row = rows.get(ns)
      return row === undefined ? undefined : snapshotOf(row)
    },
    async mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number) {
      mutateCalls.push({ ns, ops, ...(expectedRevision === undefined ? {} : { expected: expectedRevision }) })
      const row = rows.get(ns)
      if (row === undefined) throw new Error(`No configurable plugin entry "${ns}"`)
      if (expectedRevision !== undefined && row.revision !== expectedRevision) {
        const error = new Error(`settings namespace "${ns}" changed since it was read`) as Error & { code: string; expected: number; actual: number }
        error.code = 'SETTINGS_CONFLICT'
        error.expected = expectedRevision
        error.actual = row.revision
        throw error
      }
      let value = structuredClone(row.value) as Record<string, any>
      for (const op of ops) {
        const keys = [...op.path]
        const last = keys.pop()!
        let cursor = value
        for (const key of keys) {
          if (cursor[key] === undefined || typeof cursor[key] !== 'object') cursor[key] = {}
          cursor = cursor[key]
        }
        if (op.op === 'set') cursor[last] = structuredClone(op.value)
        else delete cursor[last]
      }
      rows.set(ns, { ...row, value, revision: row.revision + 1 })
    },
  }
  return {
    service,
    mutateCalls,
    describeOptions,
    rows,
    setRevision(ns: string, revision: number) {
      const row = rows.get(ns)!
      rows.set(ns, { ...row, revision })
    },
    bumpRevision(ns: string) {
      const row = rows.get(ns)!
      rows.set(ns, { ...row, revision: row.revision + 1 })
    },
  }
}

function mount(fake: ReturnType<typeof fakeSettings>) {
  const tools = new Map<string, any>()
  const ctx = {
    get: (key: string) => (key === 'settings' ? fake.service : undefined),
    tools: {
      register: (tool: any) => {
        tools.set(tool.name, tool)
        return () => {}
      },
    },
  }
  registerSettingsTools(ctx as never)
  return {
    tools,
    describe: (args: Record<string, unknown> = {}) => tools.get('settings_describe')!.execute(args),
    mutate: (args: Record<string, unknown>) => tools.get('settings_mutate')!.execute(args),
  }
}

const FIXTURE: FakeNamespace[] = [
  {
    ns: 'enpoi-orchestration',
    revision: 3,
    value: {
      toolGroups: { seats: { jarvis: { groups: { core: true } } } },
      mcpServers: { hub: { url: 'http://localhost:1', apiKey: 'hidden-in-real-redaction' } },
    },
    secretPaths: [['mcpServers', 'hub', 'apiKey']],
  },
  {
    ns: 'power',
    revision: 1,
    value: { idleSleep: { enabled: true, idleMinutes: 10 } },
  },
]

describe('settings_describe', () => {
  it('lists namespaces from the redacted describe with revisions and secret slots', async () => {
    const fake = fakeSettings(FIXTURE)
    const { describe } = mount(fake)
    const result = await describe() as any
    expect(result.ok).toBe(true)
    expect(result.namespaces).toEqual([
      { ns: 'enpoi-orchestration', revision: 3, applies: 'live', secrets: [{ path: ['mcpServers', 'hub', 'apiKey'], set: true }] },
      { ns: 'power', revision: 1, applies: 'live', secrets: [] },
    ])
    expect(fake.describeOptions.every(option => (option as { redactSecrets?: boolean }).redactSecrets === true)).toBe(true)
  })

  it('reads a namespace path and hides a schema-declared secret slot', async () => {
    const fake = fakeSettings(FIXTURE)
    const { describe } = mount(fake)
    const value = await describe({ namespace: 'enpoi-orchestration', path: ['toolGroups', 'seats'] }) as any
    expect(value.ok).toBe(true)
    expect(value.value).toEqual({ jarvis: { groups: { core: true } } })
    expect(value.revision).toBe(3)
    const hidden = await describe({ namespace: 'enpoi-orchestration', path: ['mcpServers', 'hub', 'apiKey'] }) as any
    expect(hidden).toMatchObject({ ok: true, redacted: true, secret: true, set: true })
    expect(hidden.value).toBeUndefined()
    expect(JSON.stringify(hidden)).not.toContain('hidden-in-real-redaction')
  })

  it('reports missing namespaces, missing paths, and invalid argument combinations', async () => {
    const { describe } = mount(fakeSettings(FIXTURE))
    expect(await describe({ namespace: 'nope' })).toMatchObject({ ok: false, code: 'settings_unknown_namespace' })
    expect(await describe({ namespace: 'power', path: ['idleSleep', 'missing'] })).toMatchObject({ ok: false, code: 'settings_unknown_path' })
    expect(await describe({ path: ['idleSleep'] })).toMatchObject({ ok: false, code: 'settings_bad_args' })
    expect(await mount(fakeSettings([])).describe({ namespace: 'x' })).toMatchObject({ ok: false, code: 'settings_unknown_namespace' })
  })

  it('includes the schema only when asked', async () => {
    const { describe } = mount(fakeSettings(FIXTURE))
    expect((await describe({ namespace: 'power' }) as any).schema).toBeUndefined()
    expect((await describe({ namespace: 'power', includeSchema: true }) as any).schema).toEqual({ type: 'object' })
  })
})

describe('settings_mutate', () => {
  it('applies revision-fenced path ops through settings.mutate and returns the scope summary', async () => {
    const fake = fakeSettings(FIXTURE)
    const { mutate } = mount(fake)
    const result = await mutate({
      namespace: 'enpoi-orchestration',
      expectedRevision: 3,
      ops: [
        { op: 'set', path: ['toolGroups', 'seats', 'jarvis', 'groups', 'memory'], value: true },
        { op: 'unset', path: ['toolGroups', 'seats', 'jarvis', 'groups', 'core'] },
      ],
      reason: 'enable Jarvis memory group',
    }) as any
    expect(result.ok).toBe(true)
    expect(result.namespace).toBe('enpoi-orchestration')
    expect(result.paths).toEqual(['toolGroups.seats.jarvis.groups.memory', 'toolGroups.seats.jarvis.groups.core'])
    expect(result.affected).toMatchObject({ namespace: 'enpoi-orchestration', entry: 'enpoi-orchestration', scope: 'profile' })
    expect(result.affected.sessions).toContain('every session')
    expect(result.affected.seats).toContain('every seat')
    expect(result.reason).toBe('enable Jarvis memory group')
    expect(result.revision).toBe(4)
    expect(result.readBack).toEqual({
      'toolGroups.seats.jarvis.groups.memory': true,
      'toolGroups.seats.jarvis.groups.core': null,
    })
    expect(fake.mutateCalls).toHaveLength(1)
    expect(fake.mutateCalls[0]).toMatchObject({ ns: 'enpoi-orchestration', expected: 3 })
    expect(fake.mutateCalls[0].ops).toEqual([
      { op: 'set', path: ['toolGroups', 'seats', 'jarvis', 'groups', 'memory'], value: true },
      { op: 'unset', path: ['toolGroups', 'seats', 'jarvis', 'groups', 'core'] },
    ])
  })

  it('refuses a stale expectedRevision without calling mutate', async () => {
    const fake = fakeSettings(FIXTURE)
    const { mutate } = mount(fake)
    const result = await mutate({
      namespace: 'power', expectedRevision: 0,
      ops: [{ op: 'set', path: ['idleSleep', 'idleMinutes'], value: 5 }],
    }) as any
    expect(result).toMatchObject({ ok: false, code: 'settings_conflict', expectedRevision: 0, actualRevision: 1 })
    expect(fake.mutateCalls).toHaveLength(0)
  })

  it('maps a settings-service conflict to settings_conflict', async () => {
    const fake = fakeSettings(FIXTURE)
    const { mutate } = mount(fake)
    // Simulate a concurrent writer between the revision check and the write.
    const original = fake.service.mutate
    fake.service.mutate = async () => {
      fake.bumpRevision('power')
      const error = new Error('changed since it was read') as Error & { code: string }
      error.code = 'SETTINGS_CONFLICT'
      throw error
    }
    const result = await mutate({
      namespace: 'power', expectedRevision: 1,
      ops: [{ op: 'set', path: ['idleSleep', 'idleMinutes'], value: 5 }],
    }) as any
    expect(result.ok).toBe(false)
    expect(result.code).toBe('settings_conflict')
    fake.service.mutate = original
  })

  it('refuses schema-declared secret paths, their ancestors, credential segments, and the credentials namespace', async () => {
    const fake = fakeSettings([
      ...FIXTURE,
      { ns: 'credentials', revision: 1, value: { token: 'x' } },
      { ns: 'custom', revision: 1, value: { settings: { password: 'x' } } },
    ])
    const { mutate } = mount(fake)
    const secret = await mutate({
      namespace: 'enpoi-orchestration', expectedRevision: 3,
      ops: [{ op: 'set', path: ['mcpServers', 'hub', 'apiKey'], value: 'nope' }],
    }) as any
    expect(secret).toMatchObject({ ok: false, code: 'settings_secret_path' })
    const ancestor = await mutate({
      namespace: 'enpoi-orchestration', expectedRevision: 3,
      ops: [{ op: 'unset', path: ['mcpServers', 'hub'] }],
    }) as any
    expect(ancestor).toMatchObject({ ok: false, code: 'settings_secret_path' })
    const credentialSegment = await mutate({
      namespace: 'custom', expectedRevision: 1,
      ops: [{ op: 'set', path: ['settings', 'password'], value: 'nope' }],
    }) as any
    expect(credentialSegment).toMatchObject({ ok: false, code: 'settings_secret_path' })
    const credentialNamespace = await mutate({
      namespace: 'credentials', expectedRevision: 1,
      ops: [{ op: 'set', path: ['token'], value: 'nope' }],
    }) as any
    expect(credentialNamespace).toMatchObject({ ok: false, code: 'settings_secret_path' })
    expect(fake.mutateCalls).toHaveLength(0)
  })

  it('validates op shapes without calling mutate', async () => {
    const fake = fakeSettings(FIXTURE)
    const { mutate } = mount(fake)
    const cases = [
      { namespace: 'power', expectedRevision: 1, ops: [] },
      { namespace: 'power', expectedRevision: 1, ops: [{ op: 'set', path: [], value: 1 }] },
      { namespace: 'power', expectedRevision: 1, ops: [{ op: 'set', path: ['a'] }] },
      { namespace: 'power', expectedRevision: 1, ops: [{ op: 'unset', path: ['a'], value: 1 }] },
    ]
    for (const args of cases) {
      expect(await mutate(args)).toMatchObject({ ok: false, code: 'settings_bad_args' })
    }
    // The JSON schema rejects an unknown op before execute runs.
    await expect(mutate({
      namespace: 'power', expectedRevision: 1, ops: [{ op: 'merge', path: ['a'], value: 1 }],
    })).rejects.toThrow(/must be one of/)
    expect(fake.mutateCalls).toHaveLength(0)
  })

  it('returns settings_unavailable when no settings service is mounted', async () => {
    const tools = new Map<string, any>()
    registerSettingsTools({ get: () => undefined, tools: { register: (tool: any) => { tools.set(tool.name, tool); return () => {} } } } as never)
    expect(await tools.get('settings_mutate').execute({ namespace: 'power', expectedRevision: 0, ops: [] }))
      .toMatchObject({ ok: false, code: 'settings_unavailable' })
  })

  it('presents the namespace, paths, and scope summary on the approval card', () => {
    const fake = fakeSettings(FIXTURE)
    const { tools } = mount(fake)
    const view = tools.get('settings_mutate').presentCall({
      namespace: 'power', expectedRevision: 1, ops: [{ op: 'set', path: ['idleSleep', 'idleMinutes'], value: 5 }], reason: 'shorten sleep',
    })
    expect(view).toMatchObject({ card: 'generic', kind: 'other', title: 'Mutate settings: power' })
    expect(view.content?.[0]?.text).toContain('namespace power — paths: idleSleep.idleMinutes — shorten sleep')
    expect(view.content?.[0]?.text).toContain('every session')
  })
})
