import { unlockVault } from '../../src/vault/index.ts'

const data = process.argv[2]
if (data === undefined) throw new Error('data folder is required')
await unlockVault(data)
process.stdout.write('UNLOCKED\n')
setInterval(() => {}, 1000)
