// Worker side of the Dart IDE editor. Orca gives an editor the text of a document but not its path, so the
// file is found by its content; the language server and the debugger then work on that path.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isInside, relativePath } from '../core/paths.mjs'
import { createDebugger } from './debugger.mjs'
import { startLanguageServer } from './lsp.mjs'

const SKIP = new Set(['node_modules', 'build'])
const sameText = (a, b) => a.replaceAll('\r\n', '\n') === b.replaceAll('\r\n', '\n')

export function dartFiles(root, limit = 5000) {
  const found = []
  const walk = (dir, depth) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (found.length >= limit) return
      const path = join(dir, entry.name)
      if (entry.isDirectory() && depth < 12 && !entry.name.startsWith('.') && !SKIP.has(entry.name)) walk(path, depth + 1)
      else if (entry.isFile() && entry.name.endsWith('.dart')) found.push(path)
    }
  }
  walk(root, 0)
  return found
}

// The files whose content is this text.
export const matchingFiles = (root, text) =>
  dartFiles(root).filter((file) => {
    // CRLF adds at most one byte per line, so very different sizes cannot match.
    const size = statSync(file).size
    const bytes = Buffer.byteLength(text)
    return size >= bytes - text.length / 2 && size <= bytes * 2 + 1 && sameText(readFileSync(file, 'utf8'), text)
  })

// LSP positions are a line and a UTF-16 column, as JavaScript strings count.
export function applyTextEdits(text, edits) {
  const starts = [0]
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  const offset = ({ line, character }) => Math.min(text.length, (starts[line] ?? text.length) + character)
  // From the end, so earlier offsets stay valid; edits at the same place keep their order.
  return edits
    .map((edit, i) => ({ from: offset(edit.range.start), to: offset(edit.range.end), newText: edit.newText, i }))
    .sort((a, b) => b.from - a.from || b.i - a.i)
    .reduce((result, e) => result.slice(0, e.from) + e.newText + result.slice(e.to), text)
}

// The edits of each file of a WorkspaceEdit. Creating, renaming or deleting files is not supported.
export function editsByUri(edit) {
  const byUri = new Map()
  const add = (uri, edits) => byUri.set(uri, [...(byUri.get(uri) ?? []), ...edits])
  for (const [uri, edits] of Object.entries(edit?.changes ?? {})) add(uri, edits)
  for (const change of edit?.documentChanges ?? []) {
    if (change.kind) throw new Error('This change creates or moves files, which the editor does not do')
    add(change.textDocument.uri, change.edits)
  }
  return byUri
}

export function createEditorService({ orca, workspace, focusedRun }) {
  let server = null // { root, promise }
  const diagnostics = new Map() // uri -> Diagnostic[]
  const uploads = new Map() // id -> chunks
  let lastActions = []
  let pendingRename = null
  const debug = createDebugger((state) => orca.panels.post('flutter.debug', state))

  async function workspaceRoot() {
    const ws = await workspace.focused()
    if (!ws.path) throw new Error('The Dart IDE editor needs a local workspace')
    return { root: ws.path, ws }
  }

  async function languageServer() {
    const { root, ws } = await workspaceRoot()
    const current = server
    const usable = current?.root === root && (await current.promise.catch(() => null))?.open === true
    // Another request may have replaced the server while this one waited.
    if (server !== current) return server.root === root ? server.promise : languageServer()
    if (!usable) {
      current?.promise.then((old) => old.stop(), () => {})
      diagnostics.clear()
      server = {
        root,
        promise: startLanguageServer({
          dart: ws.dart,
          root,
          onDiagnostics: (uri, list) => {
            diagnostics.set(uri, list)
            const file = fileURLToPath(uri)
            if (isInside(root, file)) {
              orca.panels.post('flutter.diagnostics', { file: relativePath(root, file), diagnostics: list.slice(0, 100) })
            }
          }
        })
      }
    }
    return server.promise
  }

  // Requests are capped at 64 KiB, so the editor sends a document in pieces.
  function upload({ id, index, total, chunk }) {
    if (typeof id !== 'string' || !Number.isInteger(index) || !Number.isInteger(total) || total > 200 || index >= total) throw new Error('Bad upload')
    if (uploads.size > 20) uploads.clear()
    const chunks = uploads.get(id) ?? new Array(total).fill(null)
    chunks[index] = String(chunk)
    uploads.set(id, chunks)
    return { ok: true }
  }

  function takeText(id) {
    const chunks = uploads.get(id)
    if (!chunks || chunks.includes(null)) throw new Error('The document did not arrive')
    uploads.delete(id)
    return chunks.join('')
  }

  // The file of the document: the one named by the editor, or the only one with this content.
  async function locate({ textId, file }) {
    const { root } = await workspaceRoot()
    const text = takeText(textId)
    if (file) {
      resolveInside(root, file)
      return { file, candidates: [] }
    }
    const candidates = matchingFiles(root, text).map((f) => relativePath(root, f))
    return { file: candidates.length === 1 ? candidates[0] : null, candidates }
  }

  function resolveInside(root, file) {
    const path = resolve(root, String(file))
    if (!isInside(root, path) || !path.endsWith('.dart')) throw new Error('Not a Dart file of this workspace')
    return path
  }

  async function document(params) {
    const { root } = await workspaceRoot()
    const path = resolveInside(root, params.file)
    const text = takeText(params.textId)
    const lsp = await languageServer()
    const uri = pathToFileURL(path).toString()
    lsp.sync(uri, text)
    // Dart publishes nothing for a file without problems, so its diagnostics cannot tell that it is ready.
    await lsp.analyzed
    return { lsp, uri, root, path, text }
  }

  const position = (p) => ({ line: Number(p.line) | 0, character: Number(p.character) | 0 })

  async function analyze(params) {
    const { uri } = await document(params)
    return { diagnostics: diagnostics.get(uri) ?? [] }
  }

  let lastItems = []
  async function complete(params) {
    const { lsp, uri } = await document(params)
    const answer = await lsp.request('textDocument/completion', { textDocument: { uri }, position: position(params.position) })
    const items = Array.isArray(answer) ? answer : (answer?.items ?? [])
    const prefix = String(params.prefix ?? '').toLowerCase()
    lastItems = items
      .filter((i) => (i.filterText ?? i.label).toLowerCase().startsWith(prefix))
      .sort((a, b) => (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label))
      .slice(0, 50)
    return {
      items: lastItems.map((i, index) => ({
        index,
        label: i.label,
        detail: String(i.detail ?? '').slice(0, 120),
        insert: i.textEdit?.newText ?? i.insertText ?? i.label
      }))
    }
  }

  // Some completions also add an import, which the server only says when asked about the item.
  async function resolveItem({ index }) {
    const item = lastItems[index]
    if (!item) return { additional: [] }
    const lsp = await languageServer()
    const resolved = await lsp.request('completionItem/resolve', item).catch(() => item)
    return { additional: resolved.additionalTextEdits ?? [] }
  }

  async function hover(params) {
    const { lsp, uri } = await document(params)
    const answer = await lsp.request('textDocument/hover', { textDocument: { uri }, position: position(params.position) })
    const contents = answer?.contents
    return { text: String(contents?.value ?? (typeof contents === 'string' ? contents : '')).slice(0, 4000) }
  }

  async function definition(params) {
    const { lsp, uri, root, path, text } = await document(params)
    const answer = await lsp.request('textDocument/definition', { textDocument: { uri }, position: position(params.position) })
    const target = (Array.isArray(answer) ? answer : [answer]).filter(Boolean)[0]
    if (!target) throw new Error('No definition found')
    const targetUri = target.targetUri ?? target.uri
    const range = target.targetSelectionRange ?? target.range
    const file = fileURLToPath(targetUri)
    if (resolve(file) === resolve(path)) return { same: true, line: range.start.line, character: range.start.character }
    const source = file === path ? text : readFileSync(file, 'utf8')
    const from = Math.max(0, range.start.line - 3)
    const inside = isInside(root, file)
    if (inside) {
      await orca.host.call('editor.open', { workspaceId: (await workspace.focused()).id, path: file }).catch((e) => orca.log(String(e?.message ?? e)))
    }
    return {
      same: false,
      file: inside ? relativePath(root, file) : file,
      line: range.start.line,
      preview: source.split(/\r?\n/).slice(from, range.start.line + 20).join('\n').slice(0, 8000)
    }
  }

  async function actions(params) {
    const { lsp, uri } = await document(params)
    const range = { start: position(params.range.start), end: position(params.range.end) }
    const near = (diagnostics.get(uri) ?? []).filter((d) => d.range.start.line <= range.end.line && d.range.end.line >= range.start.line)
    const answer = await lsp.request('textDocument/codeAction', { textDocument: { uri }, range, context: { diagnostics: near } })
    lastActions = (answer ?? []).slice(0, 60)
    return { actions: lastActions.map((a, index) => ({ index, title: a.title })) }
  }

  // Applies a WorkspaceEdit: the open document's part goes back to the editor, other files are written here.
  function apply(edit, { uri, root, text }) {
    const byUri = editsByUri(edit)
    const others = []
    let result = text
    for (const [target, edits] of byUri) {
      if (target === uri) result = applyTextEdits(result, edits)
      else {
        const file = fileURLToPath(target)
        if (!isInside(root, file)) throw new Error(`This change reaches a file outside the workspace: ${file}`)
        others.push({ file, edits })
      }
    }
    for (const { file, edits } of others) writeFileSync(file, applyTextEdits(readFileSync(file, 'utf8'), edits))
    return { text: result, changed: others.map((o) => relativePath(root, o.file)) }
  }

  async function runAction(params) {
    const doc = await document(params)
    const action = lastActions[params.index]
    if (!action) throw new Error('Ask for the actions again')
    const edits = action.edit ? [action.edit] : []
    const command = typeof action.command === 'string' ? action : action.command
    if (command) edits.push(...(await doc.lsp.execute(command)))
    let result = { text: doc.text, changed: [] }
    for (const edit of edits) {
      const next = apply(edit, { ...doc, text: result.text })
      result = { text: next.text, changed: [...result.changed, ...next.changed] }
    }
    return result
  }

  // Two steps: the first says which other files would change, the second (`confirm`) does it.
  async function rename(params) {
    const doc = await document(params)
    if (!/^[A-Za-z_$][\w$]*$/.test(String(params.newName))) throw new Error('Not a valid Dart name')
    const edit = await doc.lsp.request('textDocument/rename', { textDocument: { uri: doc.uri }, position: position(params.position), newName: params.newName })
    if (!edit) throw new Error('Nothing to rename here')
    const others = [...editsByUri(edit).keys()].filter((u) => u !== doc.uri).map((u) => relativePath(doc.root, fileURLToPath(u)))
    const key = JSON.stringify([doc.uri, params.position, params.newName, others])
    if (others.length && !(params.confirm === true && pendingRename === key)) {
      pendingRename = key
      return { confirm: others }
    }
    pendingRename = null
    return apply(edit, doc)
  }

  async function debugAttach() {
    const run = await focusedRun()
    if (!run?.links.vmService) throw new Error('Run the app in debug mode first')
    return debug.attach(run.links.vmService)
  }

  async function toggleBreakpoint({ file, line }) {
    const { root } = await workspaceRoot()
    if (!Number.isInteger(line) || line < 1) throw new Error('Bad line')
    return debug.toggleBreakpoint(resolveInside(root, file), line)
  }

  // The debugger speaks absolute paths, the editor relative ones.
  async function debugState(state = debug.state()) {
    const { root } = await workspaceRoot()
    const short = (file) => (isInside(root, file.replace(/^file:/, '')) || file.startsWith('file:') ? relativePath(root, file.startsWith('file:') ? fileURLToPath(file) : file) : file)
    return {
      ...state,
      paused: state.paused && { ...state.paused, frames: state.paused.frames.map((f) => ({ ...f, file: short(f.file) })) },
      breakpoints: Object.fromEntries(Object.entries(state.breakpoints).map(([file, lines]) => [short(file), lines]))
    }
  }

  const handlers = {
    'editor.upload': upload,
    'editor.locate': locate,
    'editor.analyze': analyze,
    'editor.complete': complete,
    'editor.resolve': resolveItem,
    'editor.hover': hover,
    'editor.definition': definition,
    'editor.actions': actions,
    'editor.runAction': runAction,
    'editor.rename': rename,
    'debug.state': () => debugState(),
    'debug.attach': async () => debugState(await debugAttach()),
    'debug.detach': async () => (await debug.detach(), debugState()),
    'debug.breakpoint': async (p) => debugState(await toggleBreakpoint(p)),
    'debug.resume': async ({ step } = {}) => (await debug.resume(step), { ok: true }),
    'debug.pause': async () => (await debug.pause(), { ok: true }),
    'debug.evaluate': async ({ expression, frame }) => ({ value: await debug.evaluate(String(expression), Number(frame) | 0) })
  }

  // Debug posts carry absolute paths, so the editor asks for `debug.state` when one arrives.
  async function dispose() {
    ;(await server?.promise.catch(() => null))?.stop()
    await debug.detach().catch(() => {})
  }

  return { handlers, dispose }
}
