/**
 * PTY target for verify-wave7a-pty.mjs: render the native-select scene inside
 * the real alternate screen with mouse tracking ON, then release capture the
 * way Chat's /select effect does. The captured byte stream proves the release
 * sequence on a real pty, not just against a fake stream.
 */
import React from 'react'
import { AlternateScreen, Box, render } from '../src/ui.js'
import { NativeSelectScene } from '../src/components/NativeSelectScene.js'
import instances from '../src/ink/instances.js'

const MESSAGE = [
  'The quick brown fox jumps over the lazy dog. 0123456789',
  'Second line: native selection must copy exactly these bytes.',
  'Third line: no border, no gutter, no leading indent.',
].join('\n')

function Harness(): React.ReactNode {
  React.useEffect(() => {
    const ink = instances.get(process.stdout)
    // Chat's nativeSelect effect: full release (1000/1002/1003/1006/1015/1007).
    ink?.suspendMouseCapture()
    return () => { instances.get(process.stdout)?.resumeMouseCapture(true) }
  }, [])
  return (
    <NativeSelectScene
      title="reply"
      text={MESSAGE}
      onClose={() => { /* Esc is not exercised here */ }}
    />
  )
}

render(
  <AlternateScreen mouseTracking>
    <Box flexDirection="column" width="100%" height="100%">
      <Harness />
    </Box>
  </AlternateScreen>,
  { stdout: process.stdout, stdin: process.stdin, exitOnCtrlC: false, patchConsole: false },
)

// No unmount: its 1049l would restore the blank main screen and erase the
// captured frame. The harness only needs the alt-screen byte stream.
setTimeout(() => process.exit(0), 900)
