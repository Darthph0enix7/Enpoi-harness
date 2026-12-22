#!/usr/bin/env node
/**
 * ONNX Runtime CPU probe for the Windows smoke lane.
 *
 * Loads `onnxruntime-node` from a built/staged tree (which loads
 * onnxruntime_binding.node -> onnxruntime.dll and needs the VC++ runtime DLLs),
 * builds a minimal Identity model in memory, creates a CPU InferenceSession and
 * runs one inference. A missing VC++ runtime or a stripped CPU DLL fails here
 * loudly instead of at the first embedding request.
 *
 * Usage: node scripts/lifecycle/onnx-probe.mjs [tree]
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

function locateOnnxRuntime(tree) {
  const candidates = [
    path.join(tree, 'node_modules', 'onnxruntime-node'),
    path.join(tree, 'node_modules', '.pnpm', 'node_modules', 'onnxruntime-node'),
    path.join(tree, 'packages', 'context', 'embedder', 'node_modules', 'onnxruntime-node'),
  ]
  const pnpmDir = path.join(tree, 'node_modules', '.pnpm')
  try {
    for (const name of fs.readdirSync(pnpmDir)) {
      if (name.startsWith('onnxruntime-node@')) {
        candidates.push(path.join(pnpmDir, name, 'node_modules', 'onnxruntime-node'))
      }
    }
  } catch { /* no .pnpm dir in a hoisted layout */ }
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate
  }
  return undefined
}

// ── Minimal ONNX protobuf builder: ModelProto{Graph{Identity(input)->output}} ──
function varint(value) {
  const bytes = []
  let remaining = BigInt(value)
  do {
    let byte = Number(remaining & 0x7fn)
    remaining >>= 7n
    if (remaining > 0n) byte |= 0x80
    bytes.push(byte)
  } while (remaining > 0n)
  return Buffer.from(bytes)
}

function tag(field, wire) {
  return varint((field << 3) | wire)
}

function bytesField(field, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  return Buffer.concat([tag(field, 2), varint(body.length), body])
}

function stringField(field, text) {
  return bytesField(field, Buffer.from(text, 'utf8'))
}

function intField(field, value) {
  return Buffer.concat([tag(field, 0), varint(value)])
}

function buildIdentityModel() {
  const shape = bytesField(1, intField(1, 3)) // TensorShapeProto{dim{3}}
  const tensorType = Buffer.concat([intField(1, 1), bytesField(2, shape)]) // elem_type=FLOAT, shape
  const typeProto = bytesField(1, tensorType)
  const valueInfo = (name) => Buffer.concat([stringField(1, name), bytesField(2, typeProto)])
  const node = Buffer.concat([
    stringField(1, 'input'),
    stringField(2, 'output'),
    stringField(3, 'identity-node'),
    stringField(4, 'Identity'),
  ])
  const graph = Buffer.concat([
    bytesField(1, node),
    stringField(2, 'identity-graph'),
    bytesField(11, valueInfo('input')),
    bytesField(12, valueInfo('output')),
  ])
  const opset = intField(2, 13) // OperatorSetIdProto{version: 13}
  return Buffer.concat([
    intField(1, 7), // ir_version
    bytesField(8, opset),
    bytesField(7, graph),
  ])
}

async function main() {
  const args = process.argv.slice(2)
  const tree = path.resolve(args[0] ?? process.cwd())
  const packageDir = locateOnnxRuntime(tree)
  if (packageDir === undefined) {
    process.stderr.write(`onnx-probe: onnxruntime-node not found under ${tree}\n`)
    return 1
  }
  const require = createRequire(pathToFileURL(path.join(packageDir, 'package.json')).href)
  const ort = require(packageDir)
  const ortVersion = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version
  const model = buildIdentityModel()
  const session = await ort.InferenceSession.create(model, { executionProviders: ['cpu'] })
  const input = new ort.Tensor('float32', Float32Array.from([1.5, -2, 3]), [3])
  const output = await session.run({ input })
  const values = Array.from(output.output.data ?? [])
  if (values.length !== 3 || values[0] !== 1.5 || values[1] !== -2 || values[2] !== 3) {
    throw new Error(`onnx-probe: Identity output mismatch: ${JSON.stringify(values)}`)
  }
  let binding
  try { binding = require.resolve(path.join(packageDir, 'bin', 'napi-v6')) } catch { binding = undefined }
  process.stdout.write(`onnx-probe: ok onnxruntime-node ${ortVersion} (cpu Identity inference returned ${JSON.stringify(values)})\n`)
  return 0
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().then((code) => { process.exitCode = code }, (error) => {
    process.stderr.write(`onnx-probe: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}

export { buildIdentityModel, locateOnnxRuntime }
