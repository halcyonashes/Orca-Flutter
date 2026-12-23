// A small client of `dart language-server` (LSP over stdio), for the Dart IDE editor.
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { killTree } from '../core/processes.mjs'

const FIRST_ANALYSIS_TIMEOUT = 30_000

// Content-Length counts bytes, so the stream is framed before it is decoded.
export function frameReader(onMessage) {
  let buffer = Buffer.alloc(0)
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
      const header = buffer.indexOf('\r\n\r\n')
      if (header < 0) return
      const length = Number(/Content-Length: *(\d+)/i.exec(buffer.subarray(0, header).toString())?.[1])
      const end = header + 4 + (Number.isFinite(length) ? length : 0)
      if (buffer.length < end) return
      const body = buffer.subarray(header + 4, end).toString('utf8')
      buffer = buffer.subarray(end)
      try {
        onMessage(JSON.parse(body))
      } catch {
        // not a message
      }
    }
  }
}

// FVM talks on the same streams: it asks to install a missing SDK, or downloads it, before Dart ever runs.
export function startupError(output) {
  const lines = stripVTControlCharacters(output)
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean)
  const reason = lines.find((line) => /not installed|not found/i.test(line)) ?? lines.at(-1)
  return ['The Dart language server did not start', reason].filter(Boolean).join(': ')
}

export async function startLanguageServer({ dart, root, onDiagnostics, startTimeout = 60_000 }) {
  const child = spawn(`${dart} language-server --protocol=lsp --client-id=orca-flutter`, {
    cwd: root,
    shell: true,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: 'pipe'
  })
  let next = 1
  let open = true
  const pending = new Map()
  const versions = new Map() // uri -> { version, text }
  let started = false
  let output = '' // what the command printed before the server answered
  let analysisDone
  const analyzed = new Promise((resolve) => (analysisDone = resolve))
  let applied = null // edits the server asked to apply while a command ran

  const send = (message) => {
    if (!open) return
    const body = JSON.stringify({ jsonrpc: '2.0', ...message })
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }
  const request = (method, params, timeout = 20_000) =>
    new Promise((resolve, reject) => {
      if (!open) return reject(new Error('The Dart language server stopped'))
      const id = next++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`The Dart language server did not answer ${method}`))
      }, timeout)
      pending.set(id, { resolve, reject, timer })
      send({ id, method, params })
    })
  const stopped = () => {
    open = false
    analysisDone()
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer)
      reject(new Error('The Dart language server stopped'))
    }
    pending.clear()
  }

  const keepOutput = (chunk) => {
    if (started) return
    output = (output + chunk).slice(-8000)
    // FVM may be downloading the SDK, so only a silent command times out.
    for (const { timer } of pending.values()) timer.refresh()
  }
  child.stdout.on('data', keepOutput)
  child.stderr.on('data', keepOutput)
  // 'close' comes after the last output, 'exit' may not.
  child.on('close', stopped)
  child.on('error', stopped)
  child.stdin.on('error', () => {})
  child.stdout.on(
    'data',
    frameReader((message) => {
      if (message.method && message.id !== undefined) {
        // A request from the server: it waits for an answer.
        if (message.method === 'workspace/applyEdit') {
          applied?.push(message.params.edit)
          return send({ id: message.id, result: { applied: applied !== null } })
        }
        const result = message.method === 'workspace/configuration' ? (message.params.items ?? []).map(() => ({})) : null
        return send({ id: message.id, result })
      }
      if (message.method === 'textDocument/publishDiagnostics') return onDiagnostics?.(message.params.uri, message.params.diagnostics)
      if (message.method === '$/analyzerStatus' && message.params.isAnalyzing === false) return analysisDone()
      const waiting = pending.get(message.id)
      if (!waiting) return
      pending.delete(message.id)
      clearTimeout(waiting.timer)
      if (message.error) waiting.reject(new Error(message.error.message))
      else waiting.resolve(message.result)
    })
  )

  try {
    await request(
      'initialize',
      {
        processId: process.pid,
        rootUri: pathToFileURL(root).toString(),
        capabilities: {
          workspace: { applyEdit: true, configuration: true, workspaceEdit: { documentChanges: true } },
          textDocument: {
            completion: { completionItem: { snippetSupport: false, resolveSupport: { properties: ['additionalTextEdits'] } } },
            hover: { contentFormat: ['plaintext'] },
            publishDiagnostics: {},
            codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix', 'refactor', 'source'] } } }
          }
        }
      },
      startTimeout
    )
  } catch {
    stopped()
    killTree(child.pid)
    throw new Error(startupError(output))
  }
  started = true
  send({ method: 'initialized', params: {} })
  // A server that never reports its status must not block the editor.
  setTimeout(analysisDone, FIRST_ANALYSIS_TIMEOUT).unref()

  return {
    get open() {
      return open
    },
    // Settles once the workspace was analyzed for the first time, or the server stopped.
    analyzed,
    // Keeps the server's copy of an open document equal to the editor's.
    sync(uri, text) {
      const known = versions.get(uri)
      if (known?.text === text) return
      const version = (known?.version ?? 0) + 1
      versions.set(uri, { version, text })
      if (known) send({ method: 'textDocument/didChange', params: { textDocument: { uri, version }, contentChanges: [{ text }] } })
      else send({ method: 'textDocument/didOpen', params: { textDocument: { uri, languageId: 'dart', version, text } } })
    },
    request,
    // Runs a server command and returns the edits it asked to apply.
    async execute(command) {
      applied = []
      try {
        await request('workspace/executeCommand', { command: command.command, arguments: command.arguments })
        return applied
      } finally {
        applied = null
      }
    },
    stop() {
      stopped()
      killTree(child.pid)
    }
  }
}
