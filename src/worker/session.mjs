// Puts the worker's modules together. Each one owns its state; this file only wires them.
import { createPidStore } from './core/processes.mjs'
import { createWorkspace } from './core/workspace.mjs'
import { createDeviceLog } from './devices/device-log.mjs'
import { createDevices } from './devices/devices.mjs'
import { createDevTools } from './devtools/devtools.mjs'
import { createRunningApp } from './devtools/running-app.mjs'
import { createWidgetPreview } from './devtools/widget-preview.mjs'
import { createEditorService } from './ide/editor-service.mjs'
import { createConfigurations } from './launch/configurations.mjs'
import { createBuilds } from './project/build.mjs'
import { createDependencies } from './project/dependencies.mjs'
import { createFvm } from './project/fvm.mjs'
import { createPlatforms } from './project/platforms.mjs'
import { createSelectedApp } from './project/selected-app.mjs'
import { createRuns } from './run/runs.mjs'
import { createTests } from './testing/tests.mjs'

// onChange fires whenever the snapshot may have changed, so the status bar and the panel can redraw.
export function createSession(orca, onChange) {
  const changed = () => {
    onChange()
    void devTools.sync()
  }

  const pids = createPidStore(orca)
  const workspace = createWorkspace(orca)
  const app = createSelectedApp({ orca, workspace })
  const devices = createDevices({ orca, workspace, app, changed })
  const configurations = createConfigurations({ orca, workspace, app, changed })
  const runs = createRuns({ orca, workspace, configurations, selectedDevice: devices.selected, changed })
  const platforms = createPlatforms({ workspace, app })
  const devTools = createDevTools({ orca, workspace, devices, runs, platforms, pids })
  const widgetPreview = createWidgetPreview({ workspace, devTools, pids })
  const deviceLog = createDeviceLog({ orca, devices })
  const tests = createTests({ orca, workspace, app, runs })
  const editor = createEditorService({ orca, workspace, focusedRun: runs.focusedRun })

  // Describes the focused workspace.
  function snapshot() {
    const run = runs.of(runs.focusedId())
    return {
      device: devices.selected(),
      configuration: configurations.selected(),
      state: run?.state ?? 'idle',
      links: run?.links ?? {},
      session: run ? { title: run.title, device: run.device } : null
    }
  }

  async function init() {
    await pids.killLeftovers()
    await configurations.load()
    await devices.load()
    await runs.loadFocus()
    onChange()
  }

  function dispose() {
    for (const module of [deviceLog, editor, tests, widgetPreview, devTools]) void module.dispose()
  }

  return {
    init,
    snapshot,
    dispose,
    workspace,
    app,
    devices,
    configurations,
    runs,
    platforms,
    devTools,
    widgetPreview,
    deviceLog,
    tests,
    builds: createBuilds({ workspace, app, configurations }),
    dependencies: createDependencies({ workspace, app }),
    fvm: createFvm({ workspace, app }),
    runningApp: createRunningApp({ workspace, runs, devTools }),
    editorHandlers: {
      ...editor.handlers,
      'editor.run': async () => ({ message: await runs.start('run') }),
      'editor.runState': async () => ({ state: (await runs.focusedRun())?.state ?? 'idle' })
    }
  }
}
