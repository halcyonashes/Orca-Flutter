import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { createSession } from './session.mjs'

function fixture() {
  const created = []
  const host = {
    'workspace.readContext': () => ({ workspaceId: 'A' }),
    'workspace.list': () => ({ workspaces: [{ id: 'A', path: process.cwd() }] }),
    'terminal.create': () => {
      const terminalId = String(created.length + 1)
      created.push(terminalId)
      return { terminalId }
    },
    'terminal.focus': () => ({}),
    'terminal.list': () => ({ terminals: created.map((id) => ({ id })), truncated: false }),
    'terminal.read': () => ({ lines: ['Flutter run key commands.'] })
  }
  host['notifications.show'] = () => ({})
  const orca = { host: { call: async (method, params) => host[method](params) }, settings: { get: async () => 'path' }, storage: { get: async () => null, set: async () => {} }, log: () => {} }
  return { session: createSession(orca, () => {}), host, created }
}

const unavailable = () => { throw new Error('host busy') }

test('overlapping launches create one terminal and a failed launch releases the guard', async () => {
  const { session, host, created } = fixture()
  const create = host['terminal.create']
  host['terminal.create'] = unavailable
  await assert.rejects(session.runs.start(), /host busy/)
  host['terminal.create'] = create
  const first = session.runs.start()
  await assert.rejects(session.runs.start(), /already in progress/)
  await first
  assert.equal(created.length, 1)
})

test('focus failure after creation does not orphan a run or allow a duplicate', async () => {
  const { session, host, created } = fixture()
  host['terminal.focus'] = unavailable
  await assert.rejects(session.runs.start(), /host busy/)
  await assert.rejects(session.runs.start(), /host busy/)
  assert.equal(created.length, 1)
})

test('a failed launch allows a new run even when the shell is still open', async () => {
  for (const error of ['Failed to build iOS app', 'Error: Gradle task assembleDebug failed with exit code 1', 'Error launching application on Pixel.', 'Failed to compile application.']) {
    const { session, host, created } = fixture()
    await session.runs.start()
    host['terminal.read'] = () => ({ lines: ['Launching lib/main.dart', error] })
    await session.runs.tick()
    assert.equal(session.snapshot().state, 'idle', error)
    await session.runs.start()
    assert.equal(created.length, 2)
  }
})

test('only a complete list confirming closure ends a run on read failure', async () => {
  const { session, host } = fixture()
  await session.runs.start()
  await session.runs.tick()
  host['terminal.read'] = unavailable
  for (const list of [host['terminal.list'], unavailable, () => ({ terminals: [], truncated: true })]) {
    host['terminal.list'] = list
    await session.runs.tick()
    assert.equal(session.snapshot().state, 'running')
  }
  host['terminal.list'] = () => ({ terminals: [], truncated: false })
  await session.runs.tick()
  assert.equal(session.snapshot().state, 'idle')
})

test('each workspace has its own run, and keys and state follow the focused one', async () => {
  const { session, host, created } = fixture()
  const sent = []
  host['terminal.sendText'] = ({ terminalId, text }) => sent.push(terminalId + text)
  host['workspace.list'] = () => ({ workspaces: ['A', 'B'].map((id) => ({ id, path: process.cwd() })) })
  await session.runs.start()
  host['workspace.readContext'] = () => ({ workspaceId: 'B' })
  session.runs.focus('B')
  assert.equal(session.snapshot().state, 'idle')
  await assert.rejects(session.runs.sendKey('q'), /Nothing is running/)
  await session.runs.start('runProfile')
  assert.equal(created.length, 2)
  await session.runs.sendKey('r')
  host['workspace.readContext'] = () => ({ workspaceId: 'A' })
  session.runs.focus('A')
  assert.equal(session.snapshot().session.title, 'Run')
  await session.runs.sendKey('R')
  assert.deepEqual(sent, ['2r', '1R'])
  host['terminal.read'] = ({ terminalId }) => ({ lines: [terminalId === '1' ? 'Application finished.' : 'Flutter run key commands.'] })
  await session.runs.tick()
  assert.equal(session.snapshot().state, 'idle')
  session.runs.focus('B')
  assert.equal(session.snapshot().state, 'running')
})

test('reload on save keeps working after a failed reload and in a remote workspace', async () => {
  const { session, host } = fixture()
  const sent = []
  host['terminal.sendText'] = ({ text }) => sent.push(text)
  host['workspace.list'] = () => ({ workspaces: [{ id: 'A', path: '/srv/app', hostId: 'ssh' }] })
  const save = { workspaceId: 'A', path: '/srv/app/lib/main.dart' }
  await session.runs.start()
  await session.runs.tick()
  await session.runs.reloadForSave(save)()
  await session.runs.reloadForSave(save)()
  host['terminal.read'] = () => ({ lines: ['Performing hot reload...', 'Try again after fixing the above error(s).'] })
  await session.runs.tick()
  assert.equal(session.snapshot().state, 'running')
  await session.runs.reloadForSave(save)()
  assert.deepEqual(sent, ['r', 'r', 'r'])
})

test('a failed desktop build on macOS or Linux ends the run', async () => {
  const { session, host } = fixture()
  await session.runs.start()
  host['terminal.read'] = () => ({ lines: ['Building macOS application...', 'Build process failed'] })
  await session.runs.tick()
  assert.equal(session.snapshot().state, 'idle')
})

test('a run in a removed workspace is dropped', async () => {
  const { session, host } = fixture()
  await session.runs.start()
  host['terminal.read'] = unavailable
  host['terminal.list'] = unavailable
  host['workspace.list'] = () => ({ workspaces: [] })
  await session.runs.tick()
  assert.equal(session.snapshot().state, 'idle')
})

test('reload on save checks workspace, file root, debug mode and the original terminal', async () => {
  const { session, host } = fixture()
  const sent = []
  host['terminal.sendText'] = (params) => sent.push(params)
  const save = { workspaceId: 'A', path: resolve('lib/main.dart') }
  await session.runs.start()
  await session.runs.tick()
  assert.equal(session.runs.reloadForSave({ ...save, workspaceId: 'B' }), null)
  assert.equal(session.runs.reloadForSave({ ...save, path: resolve('../other/main.dart') }), null)
  const reload = session.runs.reloadForSave(save)
  await reload()
  assert.deepEqual(sent, [{ terminalId: '1', text: 'r', enter: false }])
  host['terminal.read'] = () => ({ lines: ['Application finished.'] })
  await session.runs.tick()
  await session.runs.start('runProfile')
  host['terminal.read'] = () => ({ lines: ['Flutter run key commands.'] })
  await session.runs.tick()
  assert.equal(session.runs.reloadForSave(save), null)
  await reload()
  assert.equal(sent.length, 1)
})

test('a save path relative to the workspace reloads and resolves to the local file', async () => {
  const { session } = fixture()
  await session.runs.start()
  await session.runs.tick()
  assert.ok(session.runs.reloadForSave({ workspaceId: 'A', path: 'lib/main.dart' }))
  assert.equal(session.runs.reloadForSave({ workspaceId: 'A', path: '../other/main.dart' }), null)
  assert.equal(await session.workspace.absolutePath({ workspaceId: 'A', path: 'lib/main.dart' }), resolve('lib/main.dart'))
})

test('the Dart IDE shows the run terminal and follows its state', async () => {
  const { session, host } = fixture()
  let focused = 0
  host['terminal.focus'] = () => (focused++, {})
  assert.deepEqual(await session.editorHandlers['editor.runState'](), { state: 'idle' })
  await session.editorHandlers['editor.run']()
  assert.equal(focused, 1)
  assert.equal((await session.editorHandlers['editor.runState']()).state, 'starting')
})

test('an old terminal read cannot end the next run', async () => {
  const { session, host } = fixture()
  await session.runs.start()
  let finish
  host['terminal.read'] = () => new Promise((resolve) => { finish = resolve })
  const old = session.runs.tick()
  host['terminal.read'] = () => ({ lines: ['Application finished.'] })
  await session.runs.tick()
  await session.runs.start()
  finish({ lines: ['Application finished.'] })
  await old
  assert.equal(session.snapshot().state, 'starting')
})
