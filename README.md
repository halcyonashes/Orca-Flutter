# Orca Flutter

Flutter and Dart support for [Orca](https://orca.dev), modeled on [Dart-Code](https://github.com/Dart-Code/Dart-Code), the `Dart-Code.dart-code` and `Dart-Code.flutter` VS Code extensions. Orca plugins cannot load VS Code extensions, so this is a separate plugin that covers what Orca's plugin API allows.

Status: early. The pure logic is tested against the real `flutter` and `dart` CLIs. The sidebar, the DevTools pages and the widget preview were checked inside a running Orca. A full run on a device (debug session events in the sidebar, the VM service toggles through the panel) was only checked in parts: the toggles against a real VM service, the sidebar without a session.

## What it does

| Area | Features |
| --- | --- |
| Run | `flutter run`, profile, release and attach on the selected device, and Rerun. One run per workspace; Run focuses its terminal, and the controls and status bar follow the focused workspace. Reload on save only targets the debug run of the workspace that owns the saved file. Appends the `toolArgs` and `args` of the selected `.vscode/launch.json` entry and runs its `preLaunchTask` first. Launching an emulator selects it once it boots. |
| Hot reload | Reload, restart and stop from the palette, shortcuts or panel. Optional reload on save. |
| Debug tools | Widget inspector (and cancel), debug paint, repaint rainbow, slow animations, debug banner, baselines, performance overlay, platform, brightness, screenshot, widget and render tree dumps. The ones without a `flutter run` key go through the VM service, like Dart-Code. |
| Flutter sidebar | `Flutter: Open Sidebar` opens the same sidebar the VS Code extension shows (Debug Sessions, Devices, DevTools, DevTools Extensions) in a browser tab inside Orca, split to the right. DevTools draws it; the plugin provides the `Editor` service in the Dart Tooling Daemon (devices, debug sessions, select device, enable platform, hot reload and restart, open DevTools page, navigate to code). |
| DevTools | Inspector, Performance, CPU Profiler, Memory, Network, Logging, App Size, Deep Links, DTD Tools and the extensions of your packages (`/<name>_ext`) open in a tab inside Orca, connected to the running app. The plugin starts its own DTD and DevTools server, and registers the app's VM service in DTD. |
| Widget Preview | `Flutter: Start Widget Preview` runs `flutter widget-preview start --machine --web-server` wired to the same DTD and DevTools server, and opens it in a tab inside Orca. |
| Devices | One list: the devices from `flutter devices --machine`, with the one selected for Run marked, then the emulators that are not running, which start on press. The + button creates an Android emulator. "Enable <platform> for this project" shows for the platforms of your devices and emulators that the project lacks (`flutter config --enable-<p>` if disabled, then `flutter create --platforms <p> --empty .`, as Dart-Code does). Pressing the device in the status bar switches to the next one. |
| Status bar | Selected device and run state (idle, starting, running, reloading, restarting). |
| Problems | `dart analyze` results in a list. Clicking a problem opens the file. Dart Fix and Dart Format buttons. |
| Project | Pub get, upgrade, outdated and add (and add dev), build_runner, gen-l10n, clean, get and clean for all projects, dart doc, tests and coverage, Flutter doctor, upgrade and create, open in Xcode and Android Studio, copy the VM service and DTD URIs. |
| Files | Dart syntax highlighting, and New Dart file, StatelessWidget, StatefulWidget and AnimationController widget in the tab bar + menu. |
| Configurations | Panel editor of `.vscode/launch.json` entries (entry point, flavor, dart defines, `cwd`, `env`, device id, other arguments), and an app picker for monorepos. |
| Build | `flutter build` for APK, App Bundle, IPA, iOS, web, macOS, Windows and Linux, with the flavor and dart defines of the selected configuration. |
| Tests | Tree of files, groups and tests. Run all, a file, a group, one test or only the failed ones, with line coverage per file. |
| Dart IDE editor | The default editor for `.dart` files (Source stays in the view toggle), CodeMirror over the full width with syntax colors and problems underlined in the code, and Run, Reload, Restart and Stop on top. Run shows its terminal. Completion, definition, documentation on hover, quick fixes and refactors, rename and snippets through `dart language-server`; breakpoints, stepping, variables and expression evaluation through the VM service. Click a line number (or press F9) to set a breakpoint: the debugger attaches to the debug run by itself, including one you start afterwards. F12 goes to the definition, F2 renames and `Ctrl+.` (`Cmd+.` on macOS) opens Refactor / Fix. |
| Inspect and project | Widget tree that opens the source, device log (Android, iOS simulator), dependencies with upgrade and remove, FVM versions, Flutter SDK path setting. |

## FVM

Every command runs through `fvm flutter` and `fvm dart` when the project pins a version with `.fvmrc` (or the legacy `.fvm/fvm_config.json`) in the project or a parent folder. Otherwise it uses `flutter` and `dart` from PATH. The `sdkMode` setting forces one or the other.

## Install

Needs Orca 1.4.280 or newer. The plugin runs code in a worker, so Orca asks for approval. From the plugin folder:

```
orca plugin dev load .
orca plugin dev load . --approve <fingerprint>
```

Orca prints the fingerprint on the first call. After a change that adds access, reload with `orca plugin dev reload . --approve <fingerprint>`.

## Use

Select a workspace, then use any of these:

- The Flutter panel in the right sidebar.
- The command palette (`Ctrl+Shift+J`): type `Flutter`. Open Sidebar and Upgrade Packages (`--major-versions`) are only there.
- Shortcuts: Run `Ctrl+Shift+X`, Hot Reload `Ctrl+Shift+L`, Hot Restart `Ctrl+Shift+K`, Doctor `Ctrl+Shift+S`, Run Tests `Ctrl+Shift+U`, Create Project `Ctrl+Shift+P`. They are Cmd on macOS.

The panel is one page, from top to bottom:

- **Configuration**: the launch configurations and, in a monorepo, the app picker. Hidden when there is a single app without `launch.json` entries.
- **Debug Sessions**: the run of the focused workspace, with Hot Reload, Hot Restart and Stop.
- **Devices**: devices and emulators.
- **DevTools**: the DevTools pages and the extensions of your packages.
- **Flutter Tools**: collapsible groups Run (Run, Profile, Release, Attach, Rerun), Debug, Project, Tests, Build, SDK and Problems.

Settings, under the plugin in Orca's Settings:

| Setting | Default | Effect |
| --- | --- | --- |
| `hotReloadOnSave` | on | Sends `r` to the running app after an explicit save of a Dart file. Autosave does not trigger it. |
| `formatOnSave` | off | Runs `dart format` on a Dart file before an explicit save. |
| `sdkMode` | auto | `auto` follows the FVM pin, `fvm` always uses FVM, `flutter` never does. |
| `generateLocalizationsOnSave` | off | Runs `flutter gen-l10n` after an explicit save of an `.arb` file in a Flutter project. |
| `flutterSdkPath` | empty | SDK folder holding `bin/flutter`, used when FVM does not apply. |
| `notifyOnFailure` | on | Desktop notification when a build, hot reload or hot restart fails in the run terminal. |

## Launch configurations

Orca has no launch contribution point, so Run reads the workspace's `.vscode/launch.json` and
`.vscode/tasks.json`, like Dart-Code:

- The **Configuration** section at the top of the panel lists every `dart`/`flutter` entry. Click one to
  select it, and click it again to clear it; the choice is stored per plugin and resolved again on each run, so edits apply.
- Without any entry, create the first one in **Flutter Tools > Project > New launch configuration**.
- Run, Profile, Release and Attach append that entry's `args` (`--flavor uat --no-dds` …) and run its
  `preLaunchTask` command before `flutter run`: `./setup_env.sh uat && fvm flutter run --flavor uat -d <device>`.
- `preLaunchTask` matches a `label` in `.vscode/tasks.json`; a task with no `command` is skipped.
- No entry selected: plain `flutter run`, as before.
- `args`, `toolArgs`, `program`, `cwd`, `env`, `deviceId`, `preLaunchTask` and `${workspaceFolder}` /
  `${workspaceRoot}` are used. `dependsOn` and the `args` of a task are ignored.
- The task command comes from the repository and runs unreviewed in the terminal. It is shown in the
  panel and when you select the entry, so select entries only in repositories you trust.
- Chaining uses `&&`, so Windows needs PowerShell 7+ (Windows PowerShell 5.1 has no `&&`).
- A `launch.json` or `tasks.json` that does not parse fails Run with the parse error instead of falling back to plain `flutter run`.

SSH workspaces have no local files, so the list is empty there.

## Limits

Orca has no contribution point for these, so they are not part of the plugin:

- Breakpoints, completion, hover, quick fixes and snippets in Orca's own editor. The Dart IDE editor has them, for files up to about 3 MB. Orca does not tell an editor which file it shows, so the plugin finds it by content.
- Commands on the active editor file (go to super, imports, tests, sort members, toggle comment kind, fix all in workspace).
- The Flutter Property Editor. The page needs the cursor position of the active editor (`Editor.getActiveLocation`) and the analysis server over DTD. Orca gives plugins no cursor events, so it loads and never shows a widget.
- Panels inside the Orca sidebar for DevTools. A panel frame cannot embed a page (`frame-src 'none'`, no network), so DevTools, the sidebar and the widget preview are browser tabs opened with `orca tab create`. This needs the `orca` CLI; the plugin looks for `ORCA_CLI`, the macOS app bundle and `orca` on PATH.
- DevTools pages and the sidebar need a local workspace, since the plugin starts `dart tooling-daemon` and `dart devtools` there. They stop when the worker restarts; pids are kept in plugin storage and stopped on the next start.

The SDK path cannot contain spaces, because cmd, PowerShell and sh quote a program differently.

Device and emulator listing and FVM detection work on local workspaces only. SSH workspaces use plain `flutter`.

## Development

```
node --test "src/**/*.test.mjs"
orca plugin check .
```

The source has one folder per Orca runtime, plus the manifest at the root:

| Folder | Contents |
| --- | --- |
| `src/worker/` | The Node worker. `main.mjs` connects it to Orca, `session.mjs` wires the modules, `actions.mjs` holds the palette commands, `panel-requests.mjs` what the panel may ask, `save-hook.mjs` what happens on save. |
| `src/worker/<domain>/` | One folder per domain: `core` (workspace, SDK, shell, processes), `run`, `launch`, `devices`, `project`, `testing`, `devtools`, `ide`. |
| `src/panel/` | The sidebar panel: `panel.tsx` composes it, with one file per section. |
| `src/editor/` | The Dart IDE editor frame and its CodeMirror bundle. |

Tests sit next to what they cover. `src/manifest.test.mjs` checks the manifest against the worker and the panel.

The tests check the parsers against real CLI output, `dart format` through the real `dart`, and that the manifest, the worker and the panel agree on command and request names.

[Dart-Code](https://github.com/Dart-Code/Dart-Code) holds both upstream extensions (`extensions/dart` and `extensions/flutter`) and is kept as reference. The plugin never reads from it directly. `scripts/sync.sh` clones it into `.upstream/`, copies the Dart grammar and license into `syntaxes/`, regenerates `templates/` from the Dart-Code snippets and validates the manifest. The commit is pinned in `scripts/upstream.lock`: the script moves to the latest and updates the file, or stays on the pinned commit with `--no-update`.

They are not Git submodules because Orca refuses to install or list a plugin whose tree has one.

## Credits and license

MIT, see `LICENSE`. The Dart grammar in `syntaxes/dart.tmLanguage.json` comes from `dart-lang/dart-syntax-highlight` (BSD-3, see `syntaxes/dart-LICENSE.txt`). `src/editor/codemirror.js` is [CodeMirror](https://codemirror.net) (MIT, see `src/editor/codemirror-LICENSE.txt`), rebuilt with `scripts/bundle-codemirror.sh`. The file templates are built from the Dart-Code snippets. The icon is the Flutter logo, a Google trademark.
