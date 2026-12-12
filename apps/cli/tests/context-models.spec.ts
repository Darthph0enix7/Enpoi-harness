/** `dsh context models`: argument parsing, index-reference scan and status formatting. */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { modelDirectoryName } from '@deepseek-ai/dsh-embedder'
import {
  formatStatus,
  installedModels,
  parseContextModelsArgs,
  referencedModelDirs,
  type ResolvedModels,
} from '../src/context-models.ts'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-context-models-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  delete process.env.DSH_CONTEXT_MIRROR
})

describe('parseContextModelsArgs', () => {
  it('parses status and flags', () => {
    expect(parseContextModelsArgs(['models', 'status', '--json'])).toEqual({
      command: 'status', json: true, dryRun: false,
    })
    expect(parseContextModelsArgs(['models', 'fetch', '--mirror', 'https://mirror.example', '--tier', 'standard', '--model', 'granite'])).toMatchObject({
      command: 'fetch',
      mirror: 'https://mirror.example',
      tier: 'standard',
      model: 'granite',
    })
    expect(parseContextModelsArgs(['models', 'remove', '--dry-run'])).toMatchObject({
      command: 'remove',
      dryRun: true,
    })
  })

  it('rejects unknown commands and missing option values', () => {
    expect(() => parseContextModelsArgs(['models'])).toThrow(/usage/)
    expect(() => parseContextModelsArgs(['models', 'nope'])).toThrow(/usage/)
    expect(() => parseContextModelsArgs(['models', 'fetch', '--mirror'])).toThrow(/requires/)
    expect(() => parseContextModelsArgs(['models', 'fetch', '--bogus'])).toThrow(/unknown/)
    expect(() => parseContextModelsArgs(['other'])).toThrow(/usage/)
  })
})

describe('installed and referenced models', () => {
  it('lists downloaded directories and skips dotfiles', () => {
    const root = tempDir()
    mkdirSync(join(root, 'granite@rev-quint8_avx2'))
    mkdirSync(join(root, '.download.lock'))
    mkdirSync(join(root, 'gemma@rev-q4'))
    expect(installedModels(root).map(model => model.dir).sort()).toEqual([
      'gemma@rev-q4', 'granite@rev-quint8_avx2',
    ])
    expect(installedModels(join(root, 'absent'))).toEqual([])
  })

  it('collects model directories referenced by project index manifests', () => {
    const home = tempDir()
    const project = join(home, 'context', 'projects', 'p1')
    mkdirSync(project, { recursive: true })
    const db = new DatabaseSync(join(project, 'context.db'))
    db.exec(`CREATE TABLE index_manifest (
      id TEXT PRIMARY KEY, project_id TEXT, kind TEXT, model_id TEXT, model_revision TEXT,
      dimensions INTEGER, quantization TEXT, status TEXT, created_at TEXT, updated_at TEXT, data TEXT
    )`)
    db.prepare('INSERT INTO index_manifest VALUES (\'h\',\'p1\',\'embedding\',\'granite-97m-r2\',\'abc123\',384,\'quint8_avx2\',\'active\',\'t\',\'t\',NULL)').run()
    db.close()
    const keep = referencedModelDirs(home)
    expect(keep.has(modelDirectoryName({ id: 'granite-97m-r2', revision: 'abc123' }, { quant: 'quint8_avx2' }))).toBe(true)
  })

  it('returns an empty reference set without a context tree', () => {
    expect(referencedModelDirs(tempDir()).size).toBe(0)
  })
})

describe('formatStatus', () => {
  it('renders human and JSON status', () => {
    const resolved = {
      root: '/models',
      tier: 'standard',
      reason: 'standard: 63 GB RAM',
      manifest: { id: 'granite-97m-r2', revision: 'abc' },
      variant: { quant: 'quint8_avx2' },
    } as unknown as ResolvedModels
    const human = formatStatus(resolved, [{ dir: 'granite@abc-quint8_avx2', path: '/models/granite@abc-quint8_avx2' }], false)
    expect(human).toContain('tier: standard')
    expect(human).toContain('granite-97m-r2@abc quint8_avx2')
    expect(human).toContain('granite@abc-quint8_avx2')
    const json = JSON.parse(formatStatus(resolved, [], true)) as { tier: string; installed: string[] }
    expect(json.tier).toBe('standard')
    expect(json.installed).toEqual([])
  })
})
