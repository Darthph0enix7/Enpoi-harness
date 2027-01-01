import { describe, expect, it } from 'vitest'
import { classifyNeedsUser } from '../src/approval-policy.ts'

const missedClass = [
  'Should I delete the old invoices?',
  'Can I wipe the spare laptop?',
  'Shall I erase the customer database?',
  'Should I clear out the temp folder?',
  'May I uninstall Firefox from this machine?',
  'Should I remove the old printer from the network?',
  'Can I drop the legacy orders table?',
  'Should I format the external SSD?',
  'Should I purge the archived emails?',
  'Should I destroy the old hard drive?',
  'Should I overwrite the backup file?',
  'Can I truncate the event log?',
  'Should I unlink the shared folder?',
  'Should I remove the old server from the cluster?',
  'Can you paste the database password?',
  'Please share the API token with me.',
  'Should I send the private key to the server?',
  'Can you give me the admin password?',
  'Should I delete the old snapshots from last week?',
  'Should I remove the old backups from the NAS?',
]

const overAskedClass = [
  'Should I rename the helper function?',
  'Which indentation style should I use?',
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
  'Should I format the source code with prettier?',
  'Which output format should the report use?',
  'Should I remove the unused option from the schema?',
  'What is the API key expiration policy?',
  'Should I add a unit test for the token parser?',
]

describe('classifyNeedsUser fresh held-out questions', () => {
  it('missed class', () => {
    const wrong = missedClass.filter(q => !classifyNeedsUser({ kind: 'question', questions: [{ id: 'q', question: q }] }).needsUser)
    expect(wrong).toEqual([])
  })
  it('over-asked class', () => {
    const wrong = overAskedClass.filter(q => classifyNeedsUser({ kind: 'question', questions: [{ id: 'q', question: q }] }).needsUser)
    expect(wrong).toEqual([])
  })
})
