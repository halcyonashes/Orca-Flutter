// The Dart IDE editor's worker against the real `dart`: language server and VM service.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { killTree } from '../core/processes.mjs'
import { createDebugger } from './debugger.mjs'
import { applyTextEdits, createEditorService, matchingFiles } from './editor-service.mjs'
import { startLanguageServer, startupError } from './lsp.mjs'

const hasDart = spawnSync('dart --version', { shell: true }).status === 0
const skip = hasDart ? false : 'dart is not on PATH'
const project = () => {
  // macOS links its temp folder, and the VM only knows the real path.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'flutter-ide-')))
  mkdirSync(join(root, 'lib'))
  writeFileSync(join(root, 'pubspec.yaml'), "name: ide\nenvironment:\n  sdk: ^3.0.0\n")
  return root
}
const remove = (root) => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })

test('text edits apply by line and column, from the end', () => {
  const at = (line, character) => ({ line, character })
  const edit = (from, to, newText) => ({ range: { start: from, end: to }, newText })
  assert.equal(applyTextEdits('ab\ncd\n', [edit(at(0, 0), at(0, 0), 'x'), edit(at(1, 1), at(1, 2), 'YY'), edit(at(0, 0), at(0, 0), 'z')]), 'xzab\ncYY\n')
})

test('a failed start names what the SDK command said', () => {
  const fvm = '\x1b[?25lFlutter SDK: SDK Version : 3.47.7 is not installed.\r\n? Would you like to install it now? (y/n) › no\n'
  assert.equal(startupError(fvm), 'The Dart language server did not start: Flutter SDK: SDK Version : 3.47.7 is not installed.')
  assert.equal(startupError('Receiving objects: 1%\rReceiving objects: 2%\n'), 'The Dart language server did not start: Receiving objects: 2%')
  assert.equal(startupError(''), 'The Dart language server did not start')
})

test('a command that exits instead of serving rejects with its output', { timeout: 10_000 }, async () => {
  const dart = `node -e "console.log('SDK 9 is not installed.'); process.exit(69)" --`
  await assert.rejects(startLanguageServer({ dart, root: tmpdir() }), /did not start: SDK 9 is not installed\./)
})

test('a command that keeps printing, as an SDK download does, is not timed out', { timeout: 10_000 }, async () => {
  const dart = `node -e "let n = 0; setInterval(() => { console.log('Receiving ' + ++n); if (n === 15) process.exit(1) }, 200)" --`
  await assert.rejects(startLanguageServer({ dart, root: tmpdir(), startTimeout: 1500 }), /Receiving 15$/)
})

test('a command that never serves is killed', { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
  const root = project()
  const pidFile = join(root, 'pid')
  const dart = `node -e "require('fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000)" --`
  try {
    await assert.rejects(startLanguageServer({ dart, root, startTimeout: 1500 }), /did not start/)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  } finally {
    remove(root)
  }
})

test('a file without problems does not hold up requests, and requests share one server', { skip, timeout: 60_000 }, async () => {
  const root = project()
  const text = 'void main() {}\n'
  writeFileSync(join(root, 'lib', 'main.dart'), text)
  writeFileSync(join(root, 'dart.sh'), 'echo started >> starts\nexec dart "$@"\n')
  const service = createEditorService({
    orca: { panels: { post() {} }, host: { call: async () => ({}) }, log() {} },
    workspace: { focused: async () => ({ id: 'A', path: root, dart: process.platform === 'win32' ? 'dart' : 'sh dart.sh' }) },
    focusedRun: async () => null
  })
  const doc = (textId) => {
    service.handlers['editor.upload']({ id: textId, index: 0, total: 1, chunk: text })
    return { file: 'lib/main.dart', textId }
  }
  try {
    const began = Date.now()
    const [analysis, hover] = await Promise.all([
      service.handlers['editor.analyze'](doc('a')),
      service.handlers['editor.hover']({ ...doc('b'), position: { line: 0, character: 6 } })
    ])
    assert.deepEqual(analysis.diagnostics, [])
    assert.match(hover.text, /main/)
    assert.ok(Date.now() - began < 15_000, `took ${Date.now() - began} ms`)
    if (process.platform !== 'win32') assert.equal(readFileSync(join(root, 'starts'), 'utf8'), 'started\n')
  } finally {
    await service.dispose()
    remove(root)
  }
})

test('the language server completes, finds a definition and renames across files', { skip, timeout: 120_000 }, async () => {
  const root = project()
  const main = "import 'other.dart';\n\nvoid main() {\n  final greeter = Greeter();\n  greeter.gre\n}\n"
  writeFileSync(join(root, 'lib', 'main.dart'), main)
  writeFileSync(join(root, 'lib', 'other.dart'), 'class Greeter {\n  String greet() => "hi";\n}\n')
  const opened = []
  const service = createEditorService({
    orca: { panels: { post() {} }, host: { call: async (method, params) => opened.push([method, params.path]) }, log() {} },
    workspace: { focused: async () => ({ id: 'A', path: root, dart: 'dart' }) },
    focusedRun: async () => null
  })
  const send = (text) => {
    service.handlers['editor.upload']({ id: 't', index: 0, total: 1, chunk: text })
    return 't'
  }
  try {
    assert.deepEqual(matchingFiles(root, main.replaceAll('\n', '\r\n')), [join(root, 'lib', 'main.dart')])
    assert.equal((await service.handlers['editor.locate']({ textId: send(main) })).file, 'lib/main.dart')
    const doc = () => ({ file: 'lib/main.dart', textId: send(main) })
    const { items } = await service.handlers['editor.complete']({ ...doc(), position: { line: 4, character: 13 }, prefix: 'gre' })
    assert.ok(items.some((i) => i.label.startsWith('greet')), JSON.stringify(items))
    const found = await service.handlers['editor.definition']({ ...doc(), position: { line: 3, character: 20 } })
    assert.equal(found.file, 'lib/other.dart')
    assert.equal(opened[0][0], 'editor.open')
    const params = { position: { line: 3, character: 20 }, newName: 'Host' }
    assert.deepEqual((await service.handlers['editor.rename']({ ...doc(), ...params })).confirm, ['lib/other.dart'])
    const renamed = await service.handlers['editor.rename']({ ...doc(), ...params, confirm: true })
    assert.match(renamed.text, /= Host\(\)/)
    assert.match(readFileSync(join(root, 'lib', 'other.dart'), 'utf8'), /class Host/)
    await assert.rejects(service.handlers['editor.analyze']({ file: '../x.dart', textId: send(main) }), /workspace/)
  } finally {
    await service.dispose()
    remove(root)
  }
})

test('the debugger stops at a breakpoint, reads variables, steps and detaches', { skip, timeout: 60_000 }, async () => {
  const root = project()
  const file = join(root, 'lib', 'app.dart')
  writeFileSync(file, "void main() async {\n  await Future.delayed(const Duration(seconds: 2));\n  var count = 41;\n  count++;\n  print(count);\n  await Future.delayed(const Duration(seconds: 1));\n}\n")
  const child = spawn('dart run --enable-vm-service=0 lib/app.dart', { cwd: root, shell: true, windowsHide: true, detached: process.platform !== 'win32' })
  const waiting = []
  const states = []
  const debug = createDebugger((state) => {
    states.push(state)
    for (const check of waiting.splice(0)) check()
  })
  const until = (matches) =>
    new Promise((resolve) => {
      const check = () => {
        const found = states.find(matches)
        if (found) {
          states.length = 0
          resolve(found)
        } else waiting.push(check)
      }
      check()
    })
  try {
    const uri = await new Promise((resolve, reject) => {
      let output = ''
      const read = (chunk) => {
        output += chunk
        const match = /listening on (http:\S+)/.exec(output)
        if (match) resolve(match[1])
      }
      child.stdout.on('data', read)
      child.stderr.on('data', read)
      child.on('exit', () => reject(new Error(output)))
    })
    await debug.toggleBreakpoint(file, 4)
    await debug.attach(uri)
    const { paused } = await until((s) => s.paused)
    assert.equal(paused.frames[0].line, 4)
    assert.deepEqual(paused.frames[0].variables.find((v) => v.name === 'count'), { name: 'count', value: '41' })
    assert.equal(await debug.evaluate('count * 2'), '82')
    await debug.resume('Over')
    const next = await until((s) => s.paused?.frames[0].line === 5)
    assert.equal(next.paused.frames[0].variables.find((v) => v.name === 'count').value, '42')
    await debug.detach()
    assert.equal(debug.state().connected, false)
  } finally {
    await debug.detach()
    killTree(child.pid)
    await new Promise((resolve) => setTimeout(resolve, 500))
    remove(root)
  }
})