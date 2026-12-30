import { guardTempFolder } from '../../src/temp-guard.ts'

const [folder, mode, keyFile] = process.argv.slice(2)
if (folder === undefined) throw new Error('folder is required')
guardTempFolder(folder, keyFile)
process.stdout.write('READY\n')
if (mode === 'hold') setInterval(() => {}, 1000)
