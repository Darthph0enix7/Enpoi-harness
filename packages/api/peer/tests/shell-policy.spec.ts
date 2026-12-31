import { describe, expect, it } from 'vitest'
import { analyzeShellText, destructiveCommandOf } from '../src/remote-exec/shell-policy.ts'

const destructive = (command: string): boolean => destructiveCommandOf({ command }) !== undefined

describe('shared shell parser', () => {
  it('recognizes destructive commands across Windows, macOS and Linux without obvious false positives', () => {
    const flagged = [
      'rm file.txt',
      'rm -rf build',
      'sudo rm -r /tmp/x',
      'Remove-Item -Recurse C:\\temp',
      'Remove-Item -Force file.txt',
      'ri -Recurse C:\\temp',
      'del /s /q C:\\temp',
      'rd /s /q C:\\temp',
      'Clear-Disk -Number 1',
      'Format-Volume -DriveLetter D',
      'diskpart',
      'diskutil eraseDisk APFS Disk /dev/disk2',
      'find . -name "*.tmp" -delete',
      'find . -name "*.log" -delete',
      'docker compose down -v',
      'docker-compose down -v',
      'git reset --hard HEAD~1',
      'git clean -fd',
      'git checkout -- .',
      'git branch -D feature',
      'git push --force',
      'psql -c "DROP DATABASE prod"',
      'sqlite3 db "DROP TABLE users"',
      'pip uninstall foo',
      'npm uninstall foo',
      'apt-get purge foo',
      'dd if=/dev/zero of=/dev/sda',
      'mkfs.ext4 /dev/sdb1',
      'shred -u secret.txt',
      'truncate -s 0 file',
      'format C:',
    ]
    for (const command of flagged) expect(destructive(command), command).toBe(true)
    const safe = [
      'echo uninstall',
      'grep -r truncate .',
      'npm run format',
      'ls -la',
      'git status',
      'git branch -d feature',
      'git checkout main',
      'git push origin main',
      'docker compose up -d',
      'git reset --soft HEAD~1',
      'echo "rm -rf is dangerous"',
    ]
    for (const command of safe) expect(destructive(command), command).toBe(false)
    expect(destructiveCommandOf({ args: ['rm', '-rf', 'build'] })).toBeDefined()
    expect(destructiveCommandOf({ command: 'bash', stdin: 'rm -rf build' })).toBeDefined()
  })

  it('parses simple commands, wrappers, substitutions and nested shells', () => {
    const flagged = [
      'cd /tmp\nrm -rf x',
      'if true; then rm -rf x; fi',
      '/bin/rm -rf x',
      'bash -c "rm -rf x"',
      'ls | xargs rm -f',
      '$(rm x)',
      '`rm x`',
      'dsh uninstall',
      'sudo -u root /bin/rm -rf x',
      'doas rm -rf x',
      'env VAR=x rm -rf x',
      'VAR=x rm -rf x',
      'nohup rm -rf x &',
      'time -p rm -rf x',
      'command rm -rf x',
      'exec rm -rf x',
      'xargs -0 rm -rf',
      'sh -c \'rm -rf x\'',
      'zsh -lc "rm -rf x"',
      'fish -c "rm -rf x"',
      'cmd /c "del /s x"',
      'powershell -Command "Remove-Item -Recurse x"',
      'pwsh -Command "Clear-Disk -Number 1"',
      'echo "rm -rf x" | sh',
      'printf "rm -rf x" | bash',
      'sh <<EOF\nrm -rf x\nEOF',
      'sh <<< "rm -rf x"',
      'cat <<EOF | sh\nrm -rf x\nEOF',
      'psql -c "DROP DATABASE prod"',
      'sqlite3 db "DROP TABLE users"',
      'psql <<EOF\nDROP TABLE users;\nEOF',
      'echo "DROP TABLE users" | psql',
      'Remove-Item -Recurse C:\\temp',
      'ri -Force file.txt',
      'del /s /q C:\\temp',
      'rd /s /q C:\\temp',
      'Clear-Disk -Number 1',
      'Format-Volume -DriveLetter D',
      'diskpart',
      'diskutil eraseDisk APFS Disk /dev/disk2',
      'find . -name "*.tmp" -delete',
      'docker compose down -v',
      'docker-compose down -v',
      'git reset --hard HEAD~1',
      'git clean -fd',
      'npm uninstall foo',
      'winget uninstall foo',
    ]
    for (const command of flagged) expect(destructive(command), command).toBe(true)
    const safe = [
      'echo "rm -rf is dangerous"',
      'echo uninstall',
      'grep -r truncate .',
      'npm run format',
      'git status',
      'git commit -m "drop table support"',
      'grep "DROP TABLE" x.sql',
      'cat <<EOF\nrm -rf x\nEOF',
      'cat <<< "rm -rf x"',
      'echo "rm -rf x" | cat',
      'bash -c "echo uninstall"',
      'bash -c "npm run format"',
      'bash -c "git commit -m \\"drop table support\\""',
      'bash -c "grep \\"DROP TABLE\\" x.sql"',
      'command -v rm',
      'rm --help',
      'git reset --soft HEAD~1',
      'docker compose up -d',
      'diskutil list',
    ]
    for (const command of safe) expect(destructive(command), command).toBe(false)
    expect(destructiveCommandOf({ command: 'sh', stdin: 'rm -rf x' })).toBeDefined()
    expect(destructiveCommandOf({ command: 'cat', stdin: 'rm -rf x' })).toBeUndefined()
    expect(destructiveCommandOf({ command: 'bash -c "cat"', stdin: 'rm -rf x' })).toBeUndefined()
    const huge = `echo ${'a'.repeat(100_000)}`
    expect(destructive(huge)).toBe(false)
    expect(destructive(`rm -rf ${'a'.repeat(100_000)}`)).toBe(true)
  })

  it('covers wrapper value options, ssh, git/docker global options and raw-device redirects', () => {
    const flagged = [
      'ls | xargs -0 -n 1 rm',
      'ls | xargs -n1 rm',
      'ls | xargs --max-args=1 rm',
      'timeout 5 rm x',
      'timeout -s KILL 5 rm x',
      'timeout --signal=KILL 5 rm x',
      'timeout -k 2 5 rm x',
      'nice -n 5 rm x',
      'nice -n5 rm x',
      'nice --adjustment=5 rm x',
      'ionice -c 2 -n 5 rm x',
      'stdbuf -oL rm x',
      'setsid rm x',
      'ssh host rm -rf x',
      'ssh -p 22 host rm -rf x',
      'ssh -o StrictHostKeyChecking=no host rm -rf x',
      'ssh host "rm -rf x"',
      'ssh host bash -c "rm -rf x"',
      'git -C /x reset --hard',
      'git -c core.pager=cat reset --hard',
      'git --git-dir=/x reset --hard',
      'git --work-tree /x reset --hard',
      'git -C /x checkout -- .',
      'git -C /x branch -D feature',
      'docker --context prod compose down -v',
      'docker -H tcp://host rm x',
      'docker --context=prod rm x',
      'echo ok > /dev/sda',
      'echo ok >> /dev/sda',
      'echo ok >| /dev/sda',
      'echo ok >/dev/sda',
      'echo ok 2>/dev/sda',
      'echo ok > /dev/nvme0n1',
      'echo ok > /dev/hda',
      'echo ok > /dev/vda',
      'echo ok > /dev/mmcblk0',
      'echo ok > /dev/disk/by-id/foo',
      'echo ok > /dev/rdisk2',
      'echo ok > \\\\.\\PhysicalDrive0',
      'echo ok | tee /dev/sda',
      'tee -a /dev/sda',
    ]
    for (const command of flagged) expect(destructive(command), command).toBe(true)
    const safe = [
      'timeout 5 ls',
      'nice -n 5 make',
      'ssh host uptime',
      'ssh host "echo rm -rf x"',
      'ls | xargs -n 1 echo',
      'git -C /x status',
      'git -c core.pager=cat status',
      'docker --context prod ps',
      'echo ok > /dev/null',
      'echo rm > notes.txt',
      'ls 2>/dev/null',
      'echo ok | tee /dev/null',
      'tee notes.txt',
    ]
    for (const command of safe) expect(destructive(command), command).toBe(false)
    const stress = [
      '('.repeat(100_000),
      '`'.repeat(100_000),
      'a;'.repeat(50_000),
      'timeout 5 '.repeat(10_000),
    ]
    for (const command of stress) expect(analyzeShellText(command, 0), command.slice(0, 20)).toBe(false)
  })
})
