// The Dart IDE editor: CodeMirror over the full width, with answers and the paused debugger in a popup.
// Language features come from the Dart language server and the VM debugger in the worker.
import {
  Decoration,
  EditorState,
  EditorView,
  GutterMarker,
  HighlightStyle,
  StateEffect,
  StateField,
  StreamLanguage,
  acceptCompletion,
  autocompletion,
  basicSetup,
  dart,
  gutter,
  hoverTooltip,
  indentUnit,
  indentWithTab,
  keymap,
  lintGutter,
  setDiagnostics,
  snippet,
  snippetCompletion,
  syntaxHighlighting,
  tags
} from './codemirror.js'
import { SNIPPETS, snippetTemplate, type Position, type TextEdit } from './text'

type Diagnostic = { severity?: number; message: string; range: { start: Position; end: Position } }
type Frame = { index: number; name: string; file: string; line: number | null; variables: { name: string; value: string }[] }
type Debug = { connected: boolean; paused: { reason: string; frames: Frame[] } | null; breakpoints: Record<string, number[]> }

const orca = window.orca

const css = `
  * { box-sizing: border-box; }
  :root { --s-keyword: #8250df; --s-string: #0a7b34; --s-comment: #6e7781; --s-number: #b35900; --s-type: #0b62c4; --s-meta: #99651a; }
  .dark { --s-keyword: #c792ea; --s-string: #a5d6a7; --s-comment: #7f8c98; --s-number: #f7a86b; --s-type: #7cc5ff; --s-meta: #e2c08d; }
  html, body { height: 100%; margin: 0; }
  body { display: flex; flex-direction: column; background: var(--orca-background); color: var(--orca-foreground); font: 13px/1.4 var(--orca-font-sans, system-ui); }
  .bar { display: flex; flex-wrap: wrap; gap: 4px; padding: 6px 8px; border-bottom: 1px solid var(--orca-border); align-items: center; }
  .space { flex: 1; }
  button, input { font: inherit; color: inherit; background: var(--orca-muted, transparent); border: 1px solid var(--orca-border); border-radius: 6px; padding: 3px 10px; }
  button:disabled { opacity: .4; }
  button.run { background: var(--orca-accent, #3b82f6); color: var(--orca-accent-foreground, #fff); font-weight: 600; }
  .main { position: relative; flex: 1; display: flex; min-height: 0; }
  .code { flex: 1; min-width: 0; }
  .info { position: absolute; top: 8px; right: 20px; z-index: 10; width: min(420px, calc(100% - 40px)); max-height: calc(100% - 28px); overflow: auto; padding: 0 8px 8px; background: var(--orca-background); border: 1px solid var(--orca-border); border-radius: 8px; box-shadow: 0 4px 16px rgb(0 0 0 / .3); }
  .info:empty { display: none; }
  .info h4 { margin: 0; padding: 6px 0; font-size: 11px; text-transform: uppercase; opacity: .7; }
  .info button { display: block; width: 100%; text-align: left; margin-bottom: 2px; }
  pre { white-space: pre-wrap; word-break: break-word; margin: 0 0 6px; font: 12px/1.5 var(--orca-font-mono, ui-monospace, monospace); }
  .status { border-top: 1px solid var(--orca-border); padding: 2px 8px; max-height: 60px; overflow: auto; font-size: 12px; opacity: .8; }
  .dot { cursor: pointer; color: var(--orca-destructive, #e5484d); padding: 0 3px; }
  .hover { max-width: 520px; max-height: 260px; overflow: auto; margin: 0; padding: 6px 8px; }
`

const theme = EditorView.theme({
  '&': { height: '100%', background: 'var(--orca-background)', color: 'var(--orca-foreground)' },
  '.cm-scroller': { fontFamily: 'var(--orca-font-mono, ui-monospace, monospace)', lineHeight: '1.6' },
  '.cm-content': { caretColor: 'var(--orca-foreground)' },
  '.cm-cursor': { borderLeftColor: 'var(--orca-foreground)' },
  '.cm-gutters': { background: 'var(--orca-background)', color: 'var(--s-comment)', border: 'none' },
  '.cm-activeLine, .cm-activeLineGutter': { background: 'color-mix(in srgb, var(--orca-foreground) 6%, transparent)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { background: 'color-mix(in srgb, var(--orca-accent, #3b82f6) 35%, transparent)' },
  '.cm-tooltip, .cm-panels': { background: 'var(--orca-background)', color: 'var(--orca-foreground)', border: '1px solid var(--orca-border)' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { background: 'var(--orca-accent, #3b82f6)', color: 'var(--orca-accent-foreground, #fff)' },
  '.cm-breakpoints': { width: '16px' },
  '.cm-breakpoints, .cm-lineNumbers .cm-gutterElement': { cursor: 'pointer' },
  '.cm-paused': { background: 'color-mix(in srgb, var(--orca-accent, #3b82f6) 30%, transparent)' }
})

const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.atom], color: 'var(--s-keyword)' },
  { tag: tags.string, color: 'var(--s-string)' },
  { tag: tags.comment, color: 'var(--s-comment)', fontStyle: 'italic' },
  { tag: tags.number, color: 'var(--s-number)' },
  { tag: tags.typeName, color: 'var(--s-type)' },
  { tag: tags.meta, color: 'var(--s-meta)' }
])

// The breakpoint column and the highlight of the line the app is paused on.
const redraw = StateEffect.define()
const setPaused = StateEffect.define()
const pausedLine = StateField.define({
  create: () => Decoration.none,
  update(value: any, tr: any) {
    for (const effect of tr.effects) {
      if (!effect.is(setPaused)) continue
      const line = effect.value
      return line && line <= tr.state.doc.lines ? Decoration.set([Decoration.line({ class: 'cm-paused' }).range(tr.state.doc.line(line).from)]) : Decoration.none
    }
    return value.map(tr.changes)
  },
  provide: (field: any) => EditorView.decorations.from(field)
})

class Dot extends GutterMarker {
  toDOM() {
    return element('span', { className: 'dot' }, '●')
  }
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}

const offsetOf = (doc: any, { line, character }: Position): number => {
  const at = doc.line(Math.min(line + 1, doc.lines))
  return Math.min(at.to, at.from + character)
}

const positionOf = (doc: any, offset: number): Position => {
  const line = doc.lineAt(offset)
  return { line: line.number - 1, character: offset - line.from }
}

const changesOf = (doc: any, edits: TextEdit[]) => edits.map((e) => ({ from: offsetOf(doc, e.range.start), to: offsetOf(doc, e.range.end), insert: e.newText }))

async function start(): Promise<void> {
  document.head.append(element('style', { textContent: css }))
  const session = await orca.document.session({ debounceMs: 250 })
  // CodeMirror keeps "\n"; a CRLF file must be written back as it was.
  const crlf = session.value.includes('\r\n')

  const info = element('section', { className: 'info' })
  info.setAttribute('aria-label', 'Details')
  const status = element('div', { className: 'status' })
  status.setAttribute('role', 'status')

  let file: string | null = null
  let diagnostics: Diagnostic[] = []
  let debug: Debug = { connected: false, paused: null, breakpoints: {} }
  let uploads = 0
  let external = false

  const say = (message: string) => (status.textContent = message)
  const request = (name: string, input: Record<string, unknown> = {}) => orca.plugin.request(name, input, { timeoutMs: 90000 })

  // Requests are capped at 64 KiB, so the document goes in pieces. Returns the id the next request names.
  async function upload(text: string): Promise<string> {
    const id = `${Date.now()}-${++uploads}`
    const total = Math.max(1, Math.ceil(text.length / 16000))
    for (let index = 0; index < total; index++) {
      await request('editor.upload', { id, index, total, chunk: text.slice(index * 16000, (index + 1) * 16000) })
    }
    return id
  }

  async function guard(work: () => Promise<unknown>): Promise<void> {
    try {
      await work()
    } catch (error) {
      say(error instanceof Error ? error.message : String(error))
    }
  }

  const text = (): string => view.state.doc.toString()
  const cursor = (): Position => positionOf(view.state.doc, view.state.selection.main.head)

  // Runs a language request on the current text. Needs the file to be known.
  async function ask(name: string, input: Record<string, unknown> = {}) {
    if (!file) throw new Error('Choose which file this is first')
    return request(name, { file, textId: await upload(text()), ...input })
  }

  function replaceAll(next: string): void {
    const clean = next.replaceAll('\r\n', '\n')
    if (clean === text()) return
    const at = Math.min(view.state.selection.main.head, clean.length)
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: clean }, selection: { anchor: at } })
  }

  let analyzeTimer: ReturnType<typeof setTimeout>
  const analyze = () =>
    guard(async () => {
      if (!file) return
      diagnostics = (await ask('editor.analyze')).diagnostics
      showDiagnostics()
    })

  function showDiagnostics(): void {
    const doc = view.state.doc
    view.dispatch(
      setDiagnostics(
        view.state,
        diagnostics.map((d) => {
          const from = offsetOf(doc, d.range.start)
          const severity = d.severity === 1 ? 'error' : d.severity === 2 ? 'warning' : 'info'
          return { from, to: Math.max(from, offsetOf(doc, d.range.end)), severity, message: d.message }
        })
      )
    )
    say(file ?? '')
  }

  function goTo(position: Position): void {
    view.dispatch({ selection: { anchor: offsetOf(view.state.doc, position) }, scrollIntoView: true })
    view.focus()
  }

  async function completions(context: any) {
    const word = context.matchBefore(/[\w$]*/)
    const afterDot = context.state.sliceDoc(Math.max(0, word.from - 1), word.from) === '.'
    if (!context.explicit && word.from === word.to && !afterDot) return null
    const options: any[] = Object.keys(SNIPPETS)
      .filter((name) => word.text && name.startsWith(word.text))
      .map((label) => snippetCompletion(snippetTemplate(label), { label, detail: 'snippet', type: 'keyword' }))
    if (file) {
      try {
        const { items } = await ask('editor.complete', { position: positionOf(context.state.doc, context.pos), prefix: word.text })
        if (context.aborted) return null
        for (const item of items as { index: number; label: string; detail: string; insert: string }[]) {
          options.push({
            label: item.label,
            detail: item.detail,
            boost: -item.index,
            apply: (target: any, _completion: unknown, from: number, to: number) => {
              target.dispatch({ changes: { from, to, insert: item.insert }, selection: { anchor: from + item.insert.length } })
              const after = target.state.doc
              // Some completions also add an import, above the cursor.
              void guard(async () => {
                const { additional } = await request('editor.resolve', { index: item.index })
                if (additional.length && target.state.doc === after) target.dispatch({ changes: changesOf(after, additional) })
              })
            }
          })
        }
      } catch (error) {
        say(error instanceof Error ? error.message : String(error))
      }
    }
    return { from: word.from, options }
  }

  const hover = hoverTooltip(
    async (_view: unknown, pos: number) => {
      if (!file) return null
      try {
        const { text: docs } = await ask('editor.hover', { position: positionOf(view.state.doc, pos) })
        return docs ? { pos, create: () => ({ dom: element('pre', { className: 'hover' }, docs) }) } : null
      } catch {
        return null
      }
    },
    { hoverTime: 500 }
  )

  function closeInfo(): void {
    info.replaceChildren()
    view.focus()
  }
  info.onkeydown = (e) => {
    if (e.key === 'Escape') closeInfo()
  }

  // The popup shows one thing: the debugger while paused, or the last answer.
  function show(title: string, ...children: Node[]): void {
    info.replaceChildren(...(children.length ? [element('h4', {}, title), ...children, element('button', { onclick: closeInfo }, 'Close')] : []))
  }

  const definition = () =>
    guard(async () => {
      const found = await ask('editor.definition', { position: cursor() })
      if (found.same) goTo(found)
      else show('Definition', element('p', {}, `${found.file}:${found.line + 1}`), element('pre', {}, found.preview))
    })

  function applyResult(result: { text: string; changed: string[] }): void {
    replaceAll(result.text)
    if (result.changed.length) say(`Also changed: ${result.changed.join(', ')}`)
  }

  const actions = () =>
    guard(async () => {
      const { from, to } = view.state.selection.main
      const range = { start: positionOf(view.state.doc, from), end: positionOf(view.state.doc, to) }
      const { actions: list } = await ask('editor.actions', { range })
      if (list.length === 0) return void say('No actions here')
      show(
        'Refactor / Fix',
        ...list.map((a: { index: number; title: string }) =>
          element('button', { onclick: () => void guard(async () => (show(''), applyResult(await ask('editor.runAction', { index: a.index })))) }, a.title)
        )
      )
    })

  function rename(): void {
    const position = cursor()
    const input = element('input', { placeholder: 'New name' })
    const run = (confirm: boolean) =>
      guard(async () => {
        const result = await ask('editor.rename', { position, newName: input.value, confirm })
        if (result.confirm) {
          show('Rename', element('p', {}, `This also writes these files:\n${result.confirm.join(', ')}`), element('button', { onclick: () => void run(true) }, 'Rename'))
        } else {
          show('')
          applyResult(result)
        }
      })
    input.onkeydown = (e) => {
      if (e.key === 'Enter') void run(false)
    }
    show('Rename', input)
    input.focus()
  }

  function showFrame(index: number): void {
    const paused = debug.paused!
    const frame = paused.frames[index]
    const input = element('input', { placeholder: 'Evaluate expression' })
    const value = element('pre')
    input.onkeydown = (e) => {
      if (e.key === 'Enter') void guard(async () => void (value.textContent = (await request('debug.evaluate', { expression: input.value, frame: frame.index })).value))
    }
    show(
      `Paused: ${paused.reason}`,
      ...paused.frames.map((f, i) =>
        element('button', { onclick: () => showFrame(i) }, `${i === index ? '▶ ' : ''}${f.name} (${f.file.split('/').pop()}:${f.line ?? '?'})`)
      ),
      element('h4', {}, 'Variables'),
      element('pre', {}, frame.variables.map((v) => `${v.name} = ${v.value}`).join('\n') || 'None'),
      input,
      value
    )
  }

  const debugRequest = (name: string, input: Record<string, unknown> = {}) =>
    guard(async () => {
      const state = await request(name, input)
      if (state.breakpoints) applyDebug(state)
    })

  const resume = (step?: string) => {
    if (!debug.paused) return false
    void debugRequest('debug.resume', step ? { step } : {})
    return true
  }

  // Set once a breakpoint or Debug asks for the debugger, so a run started later is attached to as well.
  let wantsDebug = false
  const toggleBreakpoint = async (line: number) => {
    if (!file) return void say('Choose which file this is first')
    await debugRequest('debug.breakpoint', { file, line })
    if (!debug.breakpoints[file]?.includes(line)) return
    wantsDebug = true
    // Without a debug run this says so in the status line.
    if (!debug.connected) await debugRequest('debug.attach')
  }

  const breakpoints = gutter({
    class: 'cm-breakpoints',
    lineMarker: (target: any, block: any) =>
      file && debug.breakpoints[file]?.includes(target.state.doc.lineAt(block.from).number) ? new Dot() : null,
    lineMarkerChange: (update: any) => update.transactions.some((tr: any) => tr.effects.some((e: any) => e.is(redraw))),
    initialSpacer: () => new Dot(),
    domEventHandlers: {
      mousedown: (target: any, block: any) => (toggleBreakpoint(target.state.doc.lineAt(block.from).number), true)
    }
  })

  // Typing a snippet's name and Tab expands it, as in Dart-Code.
  function tab(target: any): boolean {
    if (acceptCompletion(target)) return true
    const head = target.state.selection.main.head
    const before = target.state.doc.lineAt(head).text.slice(0, head - target.state.doc.lineAt(head).from)
    const name = /[\w$]*$/.exec(before)![0]
    if (!Object.hasOwn(SNIPPETS, name)) return false
    snippet(snippetTemplate(name))(target, null, head - name.length, head)
    return true
  }

  const code = element('div', { className: 'code' })
  const view = new EditorView({
    parent: code,
    state: EditorState.create({
      doc: session.value.replaceAll('\r\n', '\n'),
      extensions: [
        keymap.of([
          { key: 'Tab', run: tab },
          { key: 'F12', run: () => (void definition(), true) },
          { key: 'F2', run: () => (rename(), true) },
          { key: 'Mod-.', run: () => (void actions(), true) },
          { key: 'F8', run: () => resume() },
          { key: 'F9', run: () => (toggleBreakpoint(cursor().line + 1), true) },
          { key: 'F10', run: () => resume('Over') },
          { key: 'F11', run: () => resume('Into') },
          { key: 'Shift-F11', run: () => resume('Out') },
          indentWithTab
        ]),
        breakpoints,
        lintGutter(),
        basicSetup,
        StreamLanguage.define(dart),
        syntaxHighlighting(colors),
        indentUnit.of('  '),
        autocompletion({ override: [completions] }),
        hover,
        pausedLine,
        theme,
        EditorState.readOnly.of(session.readOnly),
        EditorView.contentAttributes.of({ 'aria-label': 'Dart source' }),
        EditorView.updateListener.of((update: any) => {
          if (!update.docChanged) return
          if (!external) session.change(crlf ? text().replaceAll('\n', '\r\n') : text())
          clearTimeout(analyzeTimer)
          analyzeTimer = setTimeout(analyze, 700)
        })
      ]
    })
  })

  // The line numbers take the click too, not only the narrow dot column beside them.
  view.dom.addEventListener('mousedown', (event: MouseEvent) => {
    const number = (event.target as HTMLElement).closest('.cm-lineNumbers .cm-gutterElement')
    if (!number) return
    event.preventDefault()
    void toggleBreakpoint(Number(number.textContent))
  })

  const button = (label: string, title: string, run: () => unknown, props: Partial<HTMLButtonElement> = {}) =>
    element('button', { title, onclick: () => void run(), ...props }, label)
  const flutter = (id: string) => guard(async () => say((await request('flutter.do', { id })).message))

  const reload = button('Reload', 'Hot reload', () => flutter('hotReload'))
  const restart = button('Restart', 'Hot restart', () => flutter('hotRestart'))
  const stop = button('Stop', 'Stop the app', () => flutter('stop'))
  const debugBar = element('span', { className: 'bar', style: 'border:0;padding:0' } as Partial<HTMLSpanElement>)
  const bar = element(
    'div',
    { className: 'bar' },
    button('▶ Run', 'Run the app', () => guard(async () => say((await request('editor.run')).message)), { className: 'run' }),
    reload,
    restart,
    stop,
    element('span', { className: 'space' }),
    button('Refactor / Fix', 'Ctrl+.', actions),
    button('Rename', 'F2', rename),
    button('Definition', 'F12', definition),
    debugBar
  )

  function drawDebugBar(): void {
    const paused = !!debug.paused
    debugBar.replaceChildren(
      debug.connected
        ? button('Detach', 'Removes breakpoints from the app and resumes it', () => ((wantsDebug = false), debugRequest('debug.detach')))
        : button('Debug', 'Attaches the debugger to the debug run of this workspace', () => ((wantsDebug = true), debugRequest('debug.attach'))),
      ...(debug.connected
        ? [
            button('Continue', 'F8', () => resume(), { disabled: !paused }),
            button('Pause', 'Pause the app', () => debugRequest('debug.pause'), { disabled: paused }),
            button('Over', 'Step over (F10)', () => resume('Over'), { disabled: !paused }),
            button('Into', 'Step into (F11)', () => resume('Into'), { disabled: !paused }),
            button('Out', 'Step out (Shift+F11)', () => resume('Out'), { disabled: !paused })
          ]
        : [])
    )
  }

  function applyDebug(next: Debug): void {
    const wasPaused = debug.paused !== null
    debug = next
    drawDebugBar()
    const top = debug.paused?.frames[0]
    const line = top && top.file === file ? top.line : null
    view.dispatch({ effects: [redraw.of(null), setPaused.of(line)] })
    if (debug.paused) {
      showFrame(0)
      if (line) goTo({ line: line - 1, character: 0 })
      else if (top) say(`Paused in ${top.file}:${top.line}. Open that file in Dart IDE to see the line.`)
    } else if (wasPaused) info.replaceChildren()
  }

  // The buttons and the debugger follow the run of the focused workspace.
  async function refreshRun(): Promise<void> {
    // Run shows its terminal, which can hide this editor before the debugger attaches.
    if (document.visibilityState !== 'visible' && (!wantsDebug || debug.connected)) return
    try {
      const { state } = await request('editor.runState')
      reload.disabled = restart.disabled = stop.disabled = state === 'idle'
      if (wantsDebug && !debug.connected && state === 'running') await debugRequest('debug.attach')
    } catch {
      // Asked again in two seconds; a message here would keep replacing the status line.
      reload.disabled = restart.disabled = stop.disabled = true
    }
  }

  session.onReplace((next: string) => {
    external = true
    replaceAll(next)
    external = false
  })
  orca.plugin.on('flutter.diagnostics', (event: { file: string; diagnostics: Diagnostic[] }) => {
    if (event.file !== file) return
    diagnostics = event.diagnostics
    showDiagnostics()
  })
  // The post carries the worker's absolute paths; ask for them relative to the workspace.
  orca.plugin.on('flutter.debug', () => void debugRequest('debug.state'))

  document.body.append(bar, element('div', { className: 'main' }, code, info), status)
  drawDebugBar()
  void refreshRun()
  setInterval(() => void refreshRun(), 2000)

  await guard(async () => {
    say('Looking for this file in the workspace…')
    const found = await request('editor.locate', { textId: await upload(text()) })
    const use = (path: string) => {
      file = path
      say(`${path}: analyzing…`)
      view.dispatch({ effects: redraw.of(null) })
      void analyze()
      void debugRequest('debug.state')
    }
    if (found.file) return use(found.file)
    const input = element('input', { placeholder: 'lib/main.dart' })
    input.onkeydown = (e) => {
      if (e.key === 'Enter') {
        show('')
        use(input.value.trim())
      }
    }
    show(
      'Which file is this?',
      element('p', {}, found.candidates.length ? 'Several files have this content:' : 'No saved file of the workspace has this content. Type its path.'),
      ...found.candidates.map((path: string) => element('button', { onclick: () => (show(''), use(path)) }, path)),
      input
    )
    say('Choose the file to enable completion and breakpoints')
  })
}

void start()
