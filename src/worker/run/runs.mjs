// One Flutter run per workspace: the terminal running `flutter run|attach`, the keys typed into it and its state,
// read back from its output.
import { resolve } from 'node:path'
import { isInside } from '../core/paths.mjs'
import { hasFlag, pickFlags, runCommandText } from '../core/shell.mjs'
import { validDeviceId } from '../devices/device-list.mjs'
import { detectFailure, detectState, extractLinks } from './run-output.mjs'

// All of them accept r, R and q in their terminal.
const RUN_KINDS = {
  run: { title: 'Flutter: Run', args: 'run', mode: 'debug' },
  runProfile: { title: 'Flutter: Run (Profile)', args: 'run --profile', mode: 'profile' },
  runRelease: { title: 'Flutter: Run (Release)', args: 'run --release', mode: 'release' },
  attach: { title: 'Flutter: Attach', args: 'attach', mode: 'debug' }
}

export function createRuns({ orca, workspace, configurations, selectedDevice, changed }) {
  const runs = new Map() // workspaceId -> { terminalId, workspaceId, state, links: { devTools?, vmService? }, ... }
  const lastKinds = new Map() // workspaceId -> run kind, for rerun
  const launching = new Set() // workspace ids
  let focusedId = null

  const setRun = (workspaceId, next) => {
    if (next) runs.set(workspaceId, next)
    else runs.delete(workspaceId)
    changed()
  }

  // The status bar and the panel show the run of this workspace.
  function focus(workspaceId) {
    if (workspaceId === focusedId) return
    focusedId = workspaceId
    changed()
  }

  async function loadFocus() {
    focusedId = (await orca.host.call('workspace.readContext', {}))?.workspaceId ?? null
  }

  // The run of the workspace focused right now, asked from Orca rather than from the last event.
  async function focusedRun() {
    const ctx = await orca.host.call('workspace.readContext', {})
    return runs.get(ctx?.workspaceId)
  }

  async function start(kindId = 'run', target) {
    const ws = target ?? (await workspace.focused())
    if (launching.has(ws.id)) throw new Error('A Flutter launch is already in progress.')
    launching.add(ws.id)
    try {
      return await launch(kindId, ws)
    } finally {
      launching.delete(ws.id)
    }
  }

  // A failed read or focus can mean a busy host, not a closed terminal.
  async function terminalGone(current) {
    try {
      const { terminals, truncated } = await orca.host.call('terminal.list', { workspaceId: current.workspaceId })
      return !truncated && !terminals.some((t) => t.id === current.terminalId)
    } catch {
      // Listing also fails once the workspace itself is removed.
      try {
        const { workspaces, truncated } = await orca.host.call('workspace.list', {})
        return !truncated && !workspaces.some((w) => w.id === current.workspaceId)
      } catch {
        return false
      }
    }
  }

  async function launch(kindId, ws) {
    const kind = RUN_KINDS[kindId]
    focus(ws.id)
    const current = runs.get(ws.id)
    if (current) {
      try {
        await orca.host.call('terminal.focus', { terminalId: current.terminalId })
        return 'Already running: showing its terminal'
      } catch (error) {
        if (!(await terminalGone(current)) || runs.get(ws.id) !== current) throw error
        setRun(ws.id, null)
      }
    }
    const app = await configurations.launchTarget(ws)
    const { chosen } = app
    const device = selectedDevice()
    // `flutter attach` has no --flavor.
    let args = kindId === 'attach' ? pickFlags(app.args, ['--flavor'], { drop: true }) : app.args
    if (app.program && !hasFlag(args, '-t', '--target')) args = [...args, '-t', app.program]
    const deviceId = chosen?.deviceId ?? device?.id
    if (chosen?.deviceId && !validDeviceId(chosen.deviceId)) throw new Error(`Invalid deviceId in launch.json: ${chosen.deviceId}`)
    const text = runCommandText(`${app.flutter} ${kind.args}`, args, chosen?.preCommand ?? null, deviceId, { env: app.env, dir: app.relative })
    const { terminalId } = await orca.host.call('terminal.create', { workspaceId: ws.id, title: kind.title, command: text })
    lastKinds.set(ws.id, kindId)
    // Record ownership before focus: a focus failure must not orphan a running command.
    const shownDevice = chosen?.deviceId ?? device?.name ?? null
    setRun(ws.id, { terminalId, workspaceId: ws.id, state: 'starting', links: {}, title: kind.title.replace('Flutter: ', ''), device: shownDevice, deviceId, mode: kind.mode, root: app.dir, workspace: ws.path })
    await orca.host.call('terminal.focus', { terminalId })
    return text
  }

  // Flutter reads single keys from its terminal (r reload, R restart, q quit, p debug paint, v DevTools...).
  async function send(current, text, state) {
    if (!current) throw new Error('Nothing is running in this workspace. Run the app first.')
    await orca.host.call('terminal.sendText', { terminalId: current.terminalId, text, enter: false })
    const latest = runs.get(current.workspaceId)
    if (state && latest?.terminalId === current.terminalId) setRun(current.workspaceId, { ...latest, state })
    return `Sent "${text}" to flutter run`
  }

  const sendKey = async (text, state) => send(await focusedRun(), text, state)
  const sendKeyTo = (workspaceId, text, state) => send(runs.get(workspaceId), text, state)

  // Dart-Code dart.rerunLastDebugSession: stop the run (if any) and start the same kind again.
  async function rerun() {
    const ws = await workspace.focused()
    const current = runs.get(ws.id)
    if (current) {
      await send(current, 'q')
      for (let i = 0; i < 20 && runs.has(ws.id); i++) {
        await new Promise((resolve) => setTimeout(resolve, 500))
        await tick()
      }
      if (runs.has(ws.id)) throw new Error('The run did not stop. Stop it and run again.')
    }
    return start(lastKinds.get(ws.id) ?? 'run', ws)
  }

  // Bind the delayed save to the original debug terminal, not whichever run exists 700 ms later.
  function reloadForSave({ workspaceId, path }) {
    const run = runs.get(workspaceId)
    // Orca gives the path relative to the workspace. Remote workspaces have no local folder to check against.
    if (!run || run.mode !== 'debug' || (run.workspace && !isInside(run.workspace, resolve(run.workspace, path)))) return null
    return async () => {
      const latest = runs.get(workspaceId)
      // Flutter queues the key while it reloads, so only a build that is still starting is skipped.
      if (latest?.terminalId === run.terminalId && latest.state !== 'starting') await send(latest, 'r', 'reloading')
    }
  }

  // shortcut: failures are told apart by their text, so an identical failure that stays in the 60 lines read is
  // notified once. Revisit if repeated identical failures should notify again.
  async function notifyFailure(title, failure) {
    if ((await orca.settings.get('notifyOnFailure')) === false) return
    await orca.host.call('notifications.show', { title: `Flutter: ${title} failed`, body: failure.slice(0, 200) }).catch((e) => orca.log(String(e?.message ?? e)))
  }

  async function poll(current) {
    const id = current.workspaceId
    let lines
    try {
      const output = await orca.host.call('terminal.read', { terminalId: current.terminalId, maxLines: 60 })
      lines = output.lines
    } catch {
      if ((await terminalGone(current)) && runs.get(id) === current) setRun(id, null)
      return
    }
    // A key press or a new run replaced it while the terminal was being read.
    if (runs.get(id) !== current) return
    const found = detectFailure(lines)
    const failure = found ?? current.failure
    const state = detectState(lines)
    const links = { ...current.links, ...extractLinks(lines) }
    if (state === 'idle') setRun(id, null)
    else if ((state && state !== current.state) || JSON.stringify(links) !== JSON.stringify(current.links)) {
      setRun(id, { ...current, state: state ?? current.state, links, failure })
    } else if (failure !== current.failure) runs.set(id, { ...current, failure })
    if (found && found !== current.failure) await notifyFailure(current.title, found)
  }

  const tick = () => Promise.all([...runs.values()].map(poll))

  return {
    start,
    rerun,
    sendKey,
    sendKeyTo,
    reloadForSave,
    focus,
    loadFocus,
    focusedId: () => focusedId,
    focusedRun,
    of: (workspaceId) => runs.get(workspaceId),
    tick
  }
}
