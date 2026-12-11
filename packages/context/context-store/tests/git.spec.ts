/** Git reconciliation against a temporary repository. */

import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { reconcileCommit, reconcileCommits } from '../src/index.ts'

const repos: string[] = []

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1', HOME: repo,
    },
  }).trim()
}

async function tempRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'dsh-context-git-'))
  repos.push(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'commit.gpgsign', 'false')
  return repo
}

async function commitFile(repo: string, name: string, content: string, message: string): Promise<string> {
  await writeFile(join(repo, name), content)
  git(repo, 'add', name)
  git(repo, 'commit', '-q', '-m', message)
  return git(repo, 'rev-parse', 'HEAD')
}

afterEach(async () => {
  for (const repo of repos.splice(0)) await rm(repo, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('git reconciliation', () => {
  it('classifies reachable, reverted and rebased-away commits', async () => {
    const repo = await tempRepo()
    const reverted = await commitFile(repo, 'a.txt', 'a\n', 'Add a')
    const dropped = await commitFile(repo, 'd.txt', 'd\n', 'Add d')
    git(repo, 'reset', '--hard', reverted)
    git(repo, 'revert', '--no-edit', reverted)
    const reachable = await commitFile(repo, 'c.txt', 'c\n', 'Add c')

    expect(await reconcileCommit(repo, reachable)).toBe('reachable')
    expect(await reconcileCommit(repo, reverted)).toBe('reverted')
    expect(await reconcileCommit(repo, dropped)).toBe('unknown')
    expect(await reconcileCommit(repo, 'deadbeef')).toBe('unknown')
    const all = await reconcileCommits(repo, [reachable, reverted, dropped])
    expect(all.map(item => item.state)).toEqual(['reachable', 'reverted', 'unknown'])
  })

  it('treats a commit still reachable from a non-HEAD branch as not ancestor', async () => {
    const repo = await tempRepo()
    const base = await commitFile(repo, 'a.txt', 'a\n', 'Base')
    git(repo, 'checkout', '-q', '-b', 'side')
    const side = await commitFile(repo, 's.txt', 's\n', 'Side')
    git(repo, 'checkout', '-q', 'main')
    git(repo, 'reset', '--hard', base)
    // `side` still exists in the object store and on the `side` branch, but is
    // not an ancestor of HEAD; without a revert reference it is unknown.
    expect(await reconcileCommit(repo, side)).toBe('unknown')
  })
})
