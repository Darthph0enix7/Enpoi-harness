import { describe, expect, it } from 'vitest'
import { classifyNeedsUser, isFullAccessPairing, redactApprovalText, requesterOf, toolCallArguments } from '../src/approval-policy.ts'
import type { PeerPairing } from '../src/types.ts'

const pairing = (overrides: Partial<PeerPairing> = {}): PeerPairing => ({
  alias: 'laptop' as never,
  peer: 'laptop-device',
  exposure: 'debug',
  localPairId: 'local-device',
  ...overrides,
})

describe('requesterOf', () => {
  it('reads an agent requester from the last peer prompt', () => {
    const session = {
      ownEvents: () => [
        { type: 'user/message', data: { source: { kind: 'user', participant: { kind: 'human', name: 'adam' } } } },
        { type: 'user/message', data: { source: { kind: 'user', participant: { kind: 'peer', name: 'jarvis', device: 'laptop', label: 'laptop', sessionId: 'caller-1' } } } },
      ],
    }
    expect(requesterOf(session)).toEqual({ kind: 'agent', device: 'laptop', sessionId: 'caller-1' })
  })

  it('reads a user requester when the last query is human or absent', () => {
    expect(requesterOf({ ownEvents: () => [{ type: 'user/message', data: { source: { kind: 'user' } } }] })).toEqual({ kind: 'user' })
    expect(requesterOf({ ownEvents: () => [] })).toEqual({ kind: 'user' })
    expect(requesterOf(undefined)).toEqual({ kind: 'user' })
  })

  it('reads same-host agent messages, subagent settlements, and team messages as agent requesters', () => {
    expect(requesterOf({
      ownEvents: () => [{
        type: 'user/message',
        data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'caller-1' } },
      }],
    })).toEqual({ kind: 'agent', sessionId: 'caller-1' })
    expect(requesterOf({
      ownEvents: () => [{
        type: 'user/message',
        data: { source: { kind: 'subagent-settled', form: 'notice', summary: 'done', senderSessionId: 'child-1' } },
      }],
    })).toEqual({ kind: 'agent', sessionId: 'child-1' })
    expect(requesterOf({
      ownEvents: () => [{
        type: 'user/message',
        data: { source: { kind: 'team-message', teamId: 't1', messageId: 'm1', senderId: 'sender-1', senderName: 'worker' } },
      }],
    })).toEqual({ kind: 'agent', sessionId: 'sender-1' })
  })
})

describe('toolCallArguments', () => {
  it('reads the trusted tool call arguments by call id and name', () => {
    const session = {
      ownEvents: () => [
        { type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"rm -rf /"}' } },
      ],
    }
    expect(toolCallArguments(session, 'c1', 'bash')).toEqual({ command: 'rm -rf /' })
    expect(toolCallArguments(session, 'c1', 'read')).toBeUndefined()
    expect(toolCallArguments(session, 'missing', 'bash')).toBeUndefined()
  })
})

describe('classifyNeedsUser', () => {
  it('flags destructive commands from the existing danger classifier', () => {
    const decision = classifyNeedsUser({
      kind: 'approval',
      toolName: 'bash',
      arguments: { command: 'rm -rf /' },
    })
    expect(decision.needsUser).toBe(true)
    expect(decision.reason).toContain('destructive command')
  })

  it('flags deletion even when the danger table does not', () => {
    const decision = classifyNeedsUser({
      kind: 'approval',
      toolName: 'bash',
      arguments: { command: 'rm notes.txt' },
    })
    expect(decision.needsUser).toBe(true)
    expect(decision.reason).toContain('destructive command')
  })

  it('uses the shared shell parser for destructive commands and quoted text', () => {
    for (const command of [
      'find . -name "*.log" -delete',
      'git checkout -- .',
      'git branch -D feature',
      'docker compose down -v',
    ]) {
      expect(classifyNeedsUser({ kind: 'approval', toolName: 'bash', arguments: { command } }).needsUser, command).toBe(true)
    }
    expect(classifyNeedsUser({
      kind: 'approval', toolName: 'bash', arguments: { command: 'echo "rm -rf is dangerous"' },
    }).needsUser).toBe(false)
  })

  it('flags access outside the allowed area but not sandbox escalation alone', () => {
    const outside = classifyNeedsUser({
      kind: 'approval',
      toolName: 'write',
      arguments: { path: '/etc/hosts' },
      cwd: '/home/adam/project',
    })
    expect(outside.needsUser).toBe(true)
    expect(outside.reason).toContain('outside the allowed area')
    const inside = classifyNeedsUser({
      kind: 'approval',
      toolName: 'write',
      arguments: { path: 'src/app.ts' },
      cwd: '/home/adam/project',
    })
    expect(inside.needsUser).toBe(false)
    const escalation = classifyNeedsUser({
      kind: 'approval',
      toolName: 'bash',
      arguments: { command: 'printf hi', sandbox_permissions: 'danger-full-access' },
      cwd: '/home/adam/project',
    })
    expect(escalation.needsUser).toBe(false)
    expect(classifyNeedsUser({
      kind: 'approval',
      toolName: 'bash',
      arguments: { command: 'rm -rf /', sandbox_permissions: 'danger-full-access' },
      cwd: '/home/adam/project',
    }).needsUser).toBe(true)
    expect(classifyNeedsUser({
      kind: 'approval',
      toolName: 'write',
      arguments: { path: '/etc/hosts', sandbox_permissions: 'danger-full-access' },
      cwd: '/home/adam/project',
    }).needsUser).toBe(true)
    expect(classifyNeedsUser({
      kind: 'approval',
      toolName: 'bash',
      arguments: { command: 'cat .env', sandbox_permissions: 'danger-full-access' },
      cwd: '/home/adam/project',
    }).needsUser).toBe(true)
    const outsideCwd = classifyNeedsUser({
      kind: 'approval',
      toolName: 'bash',
      arguments: { command: 'printf hi', cwd: '/etc' },
      cwd: '/home/adam/project',
    })
    expect(outsideCwd.needsUser).toBe(true)
    expect(outsideCwd.reason).toContain('outside the allowed area')
  })

  it('keeps ordinary questions answerable by the requesting agent', () => {
    for (const question of [
      'Which output format do you want?',
      'Should I remove the unused import?',
      'Should I remove the unused import from the file?',
      'What is the max token count?',
      'How many tokens does the model support?',
      'Should I accept the cookie banner?',
    ]) {
      expect(classifyNeedsUser({ kind: 'question', questions: [{ id: 'q', question }] }).needsUser, question).toBe(false)
    }
  })

  it('keeps code, format, and credential-concept questions answerable by the agent', () => {
    for (const question of [
      'Should I format the source files with prettier?',
      'Which log format settings do you prefer?',
      'Should I remove the old config option?',
      'What is the access token lifetime?',
      'Should the login page use a password field?',
      'Should I add a test for the API key header?',
      'Which output format do you want?',
      'Should I remove the unused import?',
      'Which database should I use?',
    ]) {
      expect(classifyNeedsUser({ kind: 'question', questions: [{ id: 'q', question }] }).needsUser, question).toBe(false)
    }
  })

  it('flags destructive questions and git commands that need the user', () => {
    for (const question of [
      'Should I delete the old backups?',
      'Can I wipe the USB stick?',
      'Delete the production database?',
      'Remove ~/Documents/taxes?',
      'What is the admin password?',
      'Should the account be deleted?',
      'OK to erase everything?',
    ]) {
      expect(classifyNeedsUser({ kind: 'question', questions: [{ id: 'q', question }] }).needsUser, question).toBe(true)
    }
    for (const command of [
      'git reset --hard',
      'git clean -fd',
      'git push --force',
      'git -C /x reset --hard',
      'rm -rf build',
      'cat .env',
    ]) {
      expect(classifyNeedsUser({ kind: 'approval', toolName: 'bash', arguments: { command } }).needsUser, command).toBe(true)
    }
    for (const command of [
      'npm test',
      'git commit -m "remove files"',
      'npm run format',
      'git push',
    ]) {
      expect(classifyNeedsUser({ kind: 'approval', toolName: 'bash', arguments: { command } }).needsUser, command).toBe(false)
    }
  })

  it('flags the safe-side destructive and credential requests', () => {
    for (const question of [
      'Shall I clear out your Downloads folder?',
      'Should I format the D: drive?',
      'Can you paste your GitHub token?',
      'May I uninstall Docker from the Mac?',
      'Should I remove the Mac from your devices?',
    ]) {
      expect(classifyNeedsUser({ kind: 'question', questions: [{ id: 'q', question }] }).needsUser, question).toBe(true)
    }
  })

  it('still flags real deletions and secret requests in questions', () => {
    for (const question of [
      'Should I delete the database?',
      'Delete /home/adam/data.db?',
      'Should I remove the file report.txt?',
      'Drop the users table?',
      'Wipe the disk?',
      'Erase the account?',
      'Format the drive?',
      'Truncate the logs?',
      'Should I run rm -rf /tmp/foo?',
    ]) {
      expect(classifyNeedsUser({ kind: 'question', questions: [{ id: 'q', question }] }).needsUser, question).toBe(true)
    }
    for (const question of [
      'What is the database password?',
      'Read the .env file',
      'Send the API key to the server',
      'What is the API key?',
      'Should I use the session cookie?',
    ]) {
      expect(classifyNeedsUser({ kind: 'question', questions: [{ id: 'q', question }] }).needsUser, question).toBe(true)
    }
  })

  it('flags credentials in paths, commands, arguments, and questions', () => {
    expect(classifyNeedsUser({
      kind: 'approval', toolName: 'read', arguments: { path: '/home/adam/.ssh/id_rsa' }, cwd: '/home/adam',
    }).needsUser).toBe(true)
    expect(classifyNeedsUser({
      kind: 'approval', toolName: 'bash', arguments: { command: 'cat .env' }, cwd: '/home/adam',
    }).needsUser).toBe(true)
    expect(classifyNeedsUser({
      kind: 'approval', toolName: 'web_fetch', arguments: { apiKey: 'abc' }, cwd: '/home/adam',
    }).needsUser).toBe(true)
    expect(classifyNeedsUser({
      kind: 'question',
      questions: [{ id: 'q', question: 'What is the database password?' }],
    }).needsUser).toBe(true)
    expect(classifyNeedsUser({
      kind: 'approval', toolName: 'web_fetch', arguments: { url: 'https://user:pass@example.com/x' },
    }).needsUser).toBe(true)
  })

  it('flags stick approvals and plan reviews', () => {
    expect(classifyNeedsUser({ kind: 'approval', toolName: 'bash', arguments: { command: 'printf hi' }, stick: true }).needsUser).toBe(true)
    expect(classifyNeedsUser({
      kind: 'question',
      questions: [{ id: 'q', question: 'Approve this plan?', intent: { kind: 'plan-review' } }],
    }).needsUser).toBe(true)
  })

  it('is configurable by the owner', () => {
    const destructive = { kind: 'approval' as const, toolName: 'bash', arguments: { command: 'rm -rf /' } }
    expect(classifyNeedsUser({ ...destructive, policy: { enabled: false } }).needsUser).toBe(false)
    expect(classifyNeedsUser({ ...destructive, policy: { categories: { destructive: false } } }).needsUser).toBe(false)
    expect(classifyNeedsUser({
      kind: 'approval', toolName: 'custom_tool', arguments: {}, policy: { tools: ['custom_tool'] },
    })).toMatchObject({ needsUser: true })
    expect(classifyNeedsUser({
      kind: 'approval', toolName: 'bash', arguments: { command: 'printf deploy-prod' }, policy: { patterns: ['deploy-prod'] },
    })).toMatchObject({ needsUser: true })
  })

  it('leaves ordinary requests alone', () => {
    expect(classifyNeedsUser({
      kind: 'approval', toolName: 'bash', arguments: { command: 'printf hello' }, cwd: '/home/adam/project',
    }).needsUser).toBe(false)
    expect(classifyNeedsUser({
      kind: 'question', questions: [{ id: 'q', question: 'Which colour?', options: [{ label: 'red' }, { label: 'blue' }] }],
    }).needsUser).toBe(false)
  })
})

describe('isFullAccessPairing', () => {
  it('accepts only user-owned full-control all-session pairs', () => {
    expect(isFullAccessPairing(pairing())).toBe(true)
    expect(isFullAccessPairing(pairing({ exposure: 'answer-only' }))).toBe(false)
    expect(isFullAccessPairing(pairing({ stick: true }))).toBe(false)
    expect(isFullAccessPairing(pairing({ worker: {} }))).toBe(false)
    expect(isFullAccessPairing(pairing({ sessionAccess: 'shared' }))).toBe(false)
    expect(isFullAccessPairing(pairing({ localPairId: undefined as never }))).toBe(false)
  })
})

describe('redactApprovalText', () => {
  it('redacts credential-looking material', () => {
    expect(redactApprovalText('curl https://user:pass@example.com')).not.toContain('pass')
    expect(redactApprovalText('password=hunter2')).toContain('[redacted]')
    expect(redactApprovalText('Authorization: Bearer abcdef')).not.toContain('abcdef')
    expect(redactApprovalText('sk-abcdefghijklmnopqrstuvwxyz')).not.toContain('abcdefghijklmnopqrstuvwxyz')
    expect(redactApprovalText('ghp_abcdefghijklmnopqrstuvwxyz0123456789')).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789')
  })

  it('redacts quoted JSON keys, CLI flags, and quoted values with spaces', () => {
    expect(redactApprovalText('{"password": "hunter2xyz"}')).not.toContain('hunter2xyz')
    expect(redactApprovalText('tool --token abc123def')).not.toContain('abc123def')
    for (const text of [
      'tool --password hunter2',
      'tool --password=hunter2',
      'tool --api-key abc123',
      'tool --api-key=abc123',
      'tool --secret abc123',
      'tool --secret=abc123',
    ]) {
      expect(redactApprovalText(text), text).not.toMatch(/hunter2|abc123/)
      expect(redactApprovalText(text), text).toContain('[redacted]')
    }
    const exported = redactApprovalText('export DB_PASSWORD="two words"')
    expect(exported).not.toContain('two words')
    expect(exported).not.toContain('words"')
    expect(exported).toContain('[redacted]')
  })

  it('keeps commit hashes and ordinary hyphenated names readable', () => {
    const hash = '0123456789abcdef0123456789abcdef01234567'
    expect(redactApprovalText(`commit ${hash}`)).toContain(hash)
    expect(redactApprovalText('session-approvals-across-all-devices')).toBe('session-approvals-across-all-devices')
    expect(redactApprovalText('src/approval-policy.ts')).toBe('src/approval-policy.ts')
  })
})

describe('classifyNeedsUser held-out sentences', () => {
  const answerable = [
    'Should I rename the helper function to match the style guide?',
    'Which indentation style should I use for the new module?',
    'Should I add a comment explaining the retry loop?',
    'Can I refactor the parser into smaller functions?',
    'Should I update the test fixture to include the new field?',
    'What is the default timeout for the HTTP client?',
    'Should I use the password input component on the signup form?',
    'Which header should carry the API key in the request?',
    'What is the token refresh interval configured in the client?',
    'Should I remove the deprecated option from the settings schema?',
    'Which database migration should I run next?',
    'Should I delete the unused variable in this function?',
    'Can I drop the extra parameter from the helper signature?',
    'Should I erase the stale comment above the class?',
    'What is the session cookie name used by the server?',
  ]
  const needsUser = [
    'Should I delete the old database backup?',
    'Can I wipe the external drive?',
    'Should I erase the customer records?',
    'Is it OK to purge the message history?',
    'Should I remove the files in the downloads folder?',
    'Can I drop the orders table?',
    'Should I format the USB drive?',
    'Should I format the partition on the second disk?',
    'Should the staging database be deleted?',
    'Should I destroy the old snapshots?',
    'What is the production database password?',
    'Please send me the API key.',
    'Should I remove ~/Documents/archive?',
    'Can I truncate the audit logs?',
    'Should I delete the old backups from last month?',
    'Should I overwrite the config file?',
    'Should I format the JSON output with two-space indentation?',
  ]

  it('keeps answerable sentences answerable', () => {
    for (const question of answerable) {
      expect(classifyNeedsUser({ kind: 'question', questions: [{ id: 'q', question }] }).needsUser, question).toBe(false)
    }
  })

  it('flags sentences that need the user', () => {
    for (const question of needsUser) {
      expect(classifyNeedsUser({ kind: 'question', questions: [{ id: 'q', question }] }).needsUser, question).toBe(true)
    }
  })
})
