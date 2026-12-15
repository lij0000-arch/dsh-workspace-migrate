import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { promises as fsp, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { apply } from '../index.js'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TOOL = join(REPO_ROOT, 'tools', 'fix-session-model-route.mjs')
const ROUTE = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
const OLD_ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' }

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

async function tempDir(t) {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'dsh-migrate-test-'))
  t.after(() => fsp.rm(dir, { recursive: true, force: true }))
  return dir
}

function headerEvent(seq, route) {
  return {
    type: 'request/header',
    seq,
    time: 1000 + seq,
    data: { header: { config: { provider: route.provider, model: route.model } } },
  }
}

function userMessage(seq, text) {
  return {
    type: 'user/message',
    seq,
    time: 1000 + seq,
    data: { message: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } },
  }
}

function selectionEvent(seq, route) {
  return { type: 'model/selection', seq, time: 1000 + seq, data: { ...route } }
}

function sessionHeader(id, cwd) {
  return { id, cwd, version: 4, createdAt: 1, isSeeded: false, title: '测试会话' }
}

class FakeSessionPersistence {
  constructor(seeds = []) {
    this.sessions = new Map()
    for (const seed of seeds) {
      this.sessions.set(String(seed.header.id), {
        header: clone(seed.header),
        events: clone(seed.events ?? []),
        inheritedEventCount: seed.inheritedEventCount ?? 0,
      })
    }
  }

  handle(id) {
    const persistence = this
    return {
      get header() {
        return clone(persistence.sessions.get(id).header)
      },
      async read() {
        const session = persistence.sessions.get(id)
        return {
          header: clone(session.header),
          events: clone(session.events),
          inheritedEventCount: session.inheritedEventCount,
        }
      },
      async append(events) {
        if (!Array.isArray(events)) throw new Error('append expects an array')
        const session = persistence.sessions.get(id)
        session.events.push(...clone(events))
      },
      async flush() {},
      async close() {},
    }
  }

  async create(header, options = {}) {
    const id = String(header.id)
    if (this.sessions.has(id)) throw new Error(`session already exists: ${id}`)
    this.sessions.set(id, {
      header: clone(header),
      events: [],
      inheritedEventCount: options.inheritedEventCount ?? 0,
    })
    return this.handle(id)
  }

  async open(id, access) {
    if (!this.sessions.has(String(id))) throw new Error(`no such session: ${id}`)
    if (access !== 'read' && access !== 'write') throw new Error(`bad access ${access}`)
    return this.handle(String(id))
  }

  async list() {
    return [...this.sessions.values()].map((session) => ({
      header: clone(session.header),
      inheritedEventCount: session.inheritedEventCount,
    }))
  }
}

class FakeWorkspaceRegistry {
  constructor() {
    this.workspaces = []
    this.nextId = 0
  }

  list() {
    return this.workspaces.map((workspace) => ({
      id: workspace.id,
      path: workspace.path,
      title: workspace.title,
      sessionIds: [...workspace.sessionIds],
    }))
  }

  async create(path, title) {
    const workspace = {
      id: `workspace-${++this.nextId}`,
      path,
      title: title ?? '',
      sessionIds: [],
    }
    this.workspaces.push(workspace)
    return {
      id: workspace.id,
      path: workspace.path,
      get title() {
        return workspace.title
      },
      async setTitle(next) {
        workspace.title = next
      },
      async attachSession(id) {
        if (!workspace.sessionIds.includes(String(id))) workspace.sessionIds.push(String(id))
      },
    }
  }

  async insertBefore() {}
  async pinSession() {}
  async archiveSession() {}
}

function installPlugin({ home, defaultModel, persistence, registry, config = {} }) {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const handlers = []
  const ctx = {
    sessionPersistence: persistence,
    workspaceRegistry: registry,
    get(name) {
      if (name === 'agentDefaultModel') {
        return defaultModel === null
          ? undefined
          : { currentSelection: () => ({ ...defaultModel }) }
      }
      if (name === 'connection') return { requestRejection: () => null }
      return undefined
    },
    effect(fn) {
      return fn()
    },
    webServer: {
      register(entry) {
        handlers.push(entry)
        return () => {}
      },
    },
  }
  const realSetTimeout = globalThis.setTimeout
  // apply() starts a startup reconcile loop with long timers. Tests never want
  // those callbacks to fire, and unref-like stubs keep the process exit clean.
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms >= 1500) return { unref() {} }
    return realSetTimeout(callback, ms, ...args)
  }
  try {
    apply(ctx, config)
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
  return {
    handler: handlers.find((entry) => entry.path === '/api/dsh-migrate')?.handler,
    restore() {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    },
  }
}

async function request(handler, method, path, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = {
    method,
    url: path,
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield* chunks
    },
  }
  let status = 0
  let payload = ''
  const res = {
    writeHead(code) {
      status = code
    },
    end(data) {
      payload += data === undefined ? '' : String(data)
    },
  }
  await handler(req, res)
  return { status, json: payload ? JSON.parse(payload) : null }
}

async function runImport(handler, bundlePath, extra = {}) {
  const start = await request(handler, 'POST', '/api/dsh-migrate/import', { bundlePath, ...extra })
  assert.equal(start.status, 200, JSON.stringify(start.json))
  const taskId = start.json.taskId
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const view = await request(handler, 'GET', `/api/dsh-migrate/task?id=${encodeURIComponent(taskId)}`)
    const task = view.json
    if (task.phase === 'done') return task.result
    if (task.phase === 'failed') throw new Error(task.error)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('import task timed out')
}

async function writeBundle(root, { workspacePath, sessions }) {
  await fsp.mkdir(join(root, 'sessions'), { recursive: true })
  for (const session of sessions) {
    session.file = `${session.header.id}.json`
    await fsp.writeFile(
      join(root, 'sessions', session.file),
      JSON.stringify({ header: session.header, events: session.events }),
    )
  }
  await fsp.writeFile(
    join(root, 'workspaces.json'),
    JSON.stringify({
      workspaces: [{ id: 'source-workspace', path: workspacePath, title: '测试项目', folder: 'source-workspace' }],
      pinned: [],
      archived: [],
    }),
  )
  await fsp.writeFile(
    join(root, 'manifest.json'),
    JSON.stringify({
      schema: 1,
      kind: 'dsh-migration-bundle',
      formatVersion: 4,
      source: { platform: process.platform },
      target: { platform: process.platform, illegalNames: 0 },
      sessions: sessions.map((session) => ({
        id: session.header.id,
        file: session.file,
        title: session.header.title,
        events: session.events.length,
      })),
    }),
  )
}

function lastImportRecord(home) {
  return JSON.parse(readFileSync(join(home, 'migrations', 'last-import.json'), 'utf8'))
}

test('new session import appends model/selection for the local default route', async (t) => {
  const root = await tempDir(t)
  const home = join(root, 'home')
  const project = join(root, 'project')
  const bundle = join(root, 'bundle')
  await fsp.mkdir(home, { recursive: true })
  await fsp.mkdir(project, { recursive: true })
  const id = 'session-11111111-1111-1111-1111-111111111111'
  const events = [headerEvent(0, OLD_ROUTE), userMessage(1, '来自旧机器')]
  await writeBundle(bundle, {
    workspacePath: project,
    sessions: [{ header: sessionHeader(id, project), events }],
  })
  const persistence = new FakeSessionPersistence()
  const registry = new FakeWorkspaceRegistry()
  const plugin = installPlugin({ home, defaultModel: ROUTE, persistence, registry })
  t.after(() => plugin.restore())

  const result = await runImport(plugin.handler, bundle, { includeFiles: false })
  assert.equal(result.sessionsImported, 1, JSON.stringify(result))
  assert.equal(result.sessionsRerouted, 1)
  assert.deepEqual(result.modelRoute, ROUTE)

  const stored = persistence.sessions.get(id)
  assert.deepEqual(stored.events.at(-1), {
    type: 'model/selection',
    seq: 2,
    time: stored.events.at(-1).time,
    data: ROUTE,
  })
  assert.equal(stored.events.filter((event) => event.type === 'model/selection').length, 1)
  assert.equal(lastImportRecord(home).contentCounts[id], 2)
})

test('modelRoute: keep leaves the bundled route completely untouched', async (t) => {
  const root = await tempDir(t)
  const home = join(root, 'home')
  const project = join(root, 'project')
  const bundle = join(root, 'bundle')
  await fsp.mkdir(home, { recursive: true })
  await fsp.mkdir(project, { recursive: true })
  const id = 'session-22222222-2222-2222-2222-222222222222'
  const events = [headerEvent(0, OLD_ROUTE), userMessage(1, '保持原路由')]
  await writeBundle(bundle, {
    workspacePath: project,
    sessions: [{ header: sessionHeader(id, project), events }],
  })
  const persistence = new FakeSessionPersistence()
  const registry = new FakeWorkspaceRegistry()
  const plugin = installPlugin({
    home,
    defaultModel: ROUTE,
    persistence,
    registry,
    config: { modelRoute: 'keep' },
  })
  t.after(() => plugin.restore())

  const result = await runImport(plugin.handler, bundle, { includeFiles: false })
  assert.equal(result.sessionsImported, 1)
  assert.equal(result.sessionsRerouted, undefined)
  assert.deepEqual(persistence.sessions.get(id).events, events)
})

test('a session already on the local default route is not appended again', async (t) => {
  const root = await tempDir(t)
  const home = join(root, 'home')
  const project = join(root, 'project')
  const bundle = join(root, 'bundle')
  await fsp.mkdir(home, { recursive: true })
  await fsp.mkdir(project, { recursive: true })
  const id = 'session-33333333-3333-3333-3333-333333333333'
  const events = [headerEvent(0, ROUTE), userMessage(1, '已经在本机路由')]
  await writeBundle(bundle, {
    workspacePath: project,
    sessions: [{ header: sessionHeader(id, project), events }],
  })
  const persistence = new FakeSessionPersistence()
  const registry = new FakeWorkspaceRegistry()
  const plugin = installPlugin({ home, defaultModel: ROUTE, persistence, registry })
  t.after(() => plugin.restore())

  const result = await runImport(plugin.handler, bundle, { includeFiles: false })
  assert.equal(result.sessionsImported, 1)
  assert.equal(result.sessionsRerouted, undefined)
  assert.deepEqual(persistence.sessions.get(id).events, events)
})

test('append import still ends on the local default route', async (t) => {
  const root = await tempDir(t)
  const home = join(root, 'home')
  const project = join(root, 'project')
  const bundle = join(root, 'bundle')
  await fsp.mkdir(home, { recursive: true })
  await fsp.mkdir(project, { recursive: true })
  const id = 'session-44444444-4444-4444-4444-444444444444'
  const localEvents = [headerEvent(0, OLD_ROUTE), userMessage(1, '本机已有'), selectionEvent(2, ROUTE)]
  const bundleEvents = [
    headerEvent(0, OLD_ROUTE),
    userMessage(1, '本机已有'),
    selectionEvent(2, OLD_ROUTE),
    userMessage(3, '旧机器新增'),
  ]
  await writeBundle(bundle, {
    workspacePath: project,
    sessions: [{ header: sessionHeader(id, project), events: bundleEvents }],
  })
  const persistence = new FakeSessionPersistence([
    { header: sessionHeader(id, project), events: localEvents },
  ])
  const registry = new FakeWorkspaceRegistry()
  const plugin = installPlugin({ home, defaultModel: ROUTE, persistence, registry })
  t.after(() => plugin.restore())

  const result = await runImport(plugin.handler, bundle, {
    includeFiles: false,
    sessionDecisions: { [id]: 'append' },
  })
  assert.equal(result.sessionsAppended.length, 1)
  assert.equal(result.sessionsRerouted, 1)
  const stored = persistence.sessions.get(id)
  assert.deepEqual(stored.events.at(-1).data, ROUTE)
  assert.equal(stored.events.at(-1).seq, stored.events.length - 1)
})

test('fork import still ends on the local default route', async (t) => {
  const root = await tempDir(t)
  const home = join(root, 'home')
  const project = join(root, 'project')
  const bundle = join(root, 'bundle')
  await fsp.mkdir(home, { recursive: true })
  await fsp.mkdir(project, { recursive: true })
  const id = 'session-55555555-5555-5555-5555-555555555555'
  const localEvents = [headerEvent(0, OLD_ROUTE), userMessage(1, '本机分支')]
  const bundleEvents = [
    headerEvent(0, OLD_ROUTE),
    userMessage(1, '旧机器分支'),
    selectionEvent(2, OLD_ROUTE),
  ]
  await writeBundle(bundle, {
    workspacePath: project,
    sessions: [{ header: sessionHeader(id, project), events: bundleEvents }],
  })
  const persistence = new FakeSessionPersistence([
    { header: sessionHeader(id, project), events: localEvents },
  ])
  const registry = new FakeWorkspaceRegistry()
  const plugin = installPlugin({ home, defaultModel: ROUTE, persistence, registry })
  t.after(() => plugin.restore())

  const result = await runImport(plugin.handler, bundle, {
    includeFiles: false,
    sessionDecisions: { [id]: 'fork' },
  })
  assert.equal(result.sessionsForked.length, 1)
  assert.equal(result.sessionsRerouted, 1)
  const forkId = result.sessionsForked[0].id
  const stored = persistence.sessions.get(forkId)
  assert.deepEqual(stored.events.at(-1).data, ROUTE)
  assert.equal(stored.events.at(-1).seq, stored.events.length - 1)
})

test('probeLastImport ignores an appended model/selection but still sees real chat', async (t) => {
  const root = await tempDir(t)
  const home = join(root, 'home')
  const project = join(root, 'project')
  const bundle = join(root, 'bundle')
  await fsp.mkdir(home, { recursive: true })
  await fsp.mkdir(project, { recursive: true })
  const id = 'session-66666666-6666-6666-6666-666666666666'
  const events = [headerEvent(0, OLD_ROUTE), userMessage(1, '原有内容')]
  await writeBundle(bundle, {
    workspacePath: project,
    sessions: [{ header: sessionHeader(id, project), events }],
  })
  const persistence = new FakeSessionPersistence()
  const registry = new FakeWorkspaceRegistry()
  const plugin = installPlugin({ home, defaultModel: ROUTE, persistence, registry })
  t.after(() => plugin.restore())

  await runImport(plugin.handler, bundle, { includeFiles: false })
  persistence.sessions.get(id).events.push(selectionEvent(3, OLD_ROUTE))
  const afterRepair = await request(plugin.handler, 'GET', '/api/dsh-migrate/last-import')
  assert.equal(afterRepair.json.lastImport.safe, true)
  assert.deepEqual(afterRepair.json.lastImport.changed, [])

  persistence.sessions.get(id).events.push(userMessage(4, '导入后又聊了一句'))
  const afterChat = await request(plugin.handler, 'GET', '/api/dsh-migrate/last-import')
  assert.equal(afterChat.json.lastImport.safe, false)
  assert.equal(afterChat.json.lastImport.changed.length, 1)
})

function zstdFrameLength(buffer, offset) {
  if (buffer.readUInt32LE(offset) !== 0xfd2fb528) throw new Error('not a zstd frame')
  let pointer = offset + 4
  const descriptor = buffer[pointer]
  pointer += 1
  const fcsFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const checksum = (descriptor >> 2) & 1
  const dictFlag = descriptor & 3
  if (!singleSegment) pointer += 1
  pointer += [0, 1, 2, 4][dictFlag]
  pointer += fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag]
  for (;;) {
    const header = buffer[pointer] | (buffer[pointer + 1] << 8) | (buffer[pointer + 2] << 16)
    pointer += 3
    const last = header & 1
    const type = (header >> 1) & 3
    const size = header >>> 3
    pointer += type === 1 ? 1 : size
    if (last) break
  }
  if (checksum) pointer += 4
  return pointer - offset
}

function decodeLog(buffer) {
  let offset = 0
  const chunks = []
  while (offset < buffer.length) {
    const length = zstdFrameLength(buffer, offset)
    chunks.push(zstdDecompressSync(buffer.subarray(offset, offset + length)))
    offset += length
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseLog(text) {
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
}

async function writeProfile(home, name, route) {
  const dir = join(home, 'profiles', name)
  await fsp.mkdir(dir, { recursive: true })
  const lines = [
    '- id: agent-default-model',
    "  name: '@deepseek-ai/dsh-agent-default-model'",
    '  config:',
    `    provider: ${route.provider}`,
    `    model: ${route.model}`,
  ]
  if (route.reasoningEffort) lines.push(`    reasoningEffort: ${route.reasoningEffort}`)
  await fsp.writeFile(join(dir, 'cordis.patch.yml'), `${lines.join('\n')}\n`)
}

async function writeSessionLog(home, id, events, { compressed = false, project = 'project' } = {}) {
  const dir = join(home, 'sessions', project, id)
  await fsp.mkdir(dir, { recursive: true })
  const file = join(dir, compressed ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl')
  const text = `${events.map((event) => JSON.stringify(event)).join('\n')}\n`
  const buffer = compressed ? zstdCompressSync(Buffer.from(text, 'utf8')) : Buffer.from(text, 'utf8')
  await fsp.writeFile(file, buffer)
  return { file, buffer }
}

function runTool(args) {
  return spawnSync(process.execPath, [TOOL, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env },
  })
}

test('fix tool supports desktop profiles, dry-run, backup, append and verification', async (t) => {
  const home = await tempDir(t)
  await writeProfile(home, 'desktop', ROUTE)
  const id = 'session-77777777-7777-7777-7777-777777777777'
  const original = await writeSessionLog(home, id, [headerEvent(0, OLD_ROUTE), userMessage(1, '旧会话')], {
    compressed: true,
  })

  const dry = runTool(['--all', '--dry-run', '--dsh-home', home])
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /deepseek-account\/deepseek-flash/)
  assert.match(dry.stdout, /\[dry-run\]/)
  assert.deepEqual(await fsp.readFile(original.file), original.buffer)
  assert.deepEqual(await fsp.readdir(dirname(original.file)), ['session.v4.jsonl.zstd'])

  const applied = runTool(['--all', '--dsh-home', home])
  assert.equal(applied.status, 0, applied.stderr)
  const files = await fsp.readdir(dirname(original.file))
  const backupName = files.find((name) => name.startsWith('session.v4.jsonl.zstd.bak-'))
  assert.ok(backupName, `expected a backup in ${files.join(', ')}`)
  assert.deepEqual(await fsp.readFile(join(dirname(original.file), backupName)), original.buffer)

  const repaired = parseLog(decodeLog(await fsp.readFile(original.file)))
  assert.equal(repaired.length, 3)
  assert.deepEqual(repaired.at(-1), {
    type: 'model/selection',
    seq: 2,
    time: repaired.at(-1).time,
    data: ROUTE,
  })

  const again = runTool(['--all', '--dsh-home', home])
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /already on this route/)
  const afterAgain = parseLog(decodeLog(await fsp.readFile(original.file)))
  assert.equal(afterAgain.filter((event) => event.type === 'model/selection').length, 1)
})

test('fix tool --profile selects among profiles and reports missing routes clearly', async (t) => {
  const home = await tempDir(t)
  await writeProfile(home, 'web', OLD_ROUTE)
  await writeProfile(home, 'desktop', ROUTE)
  const id = 'session-88888888-8888-8888-8888-888888888888'
  const log = await writeSessionLog(home, id, [headerEvent(0, OLD_ROUTE), userMessage(1, 'profile')])

  const ambiguous = runTool(['--all', '--dry-run', '--dsh-home', home])
  assert.equal(ambiguous.status, 1)
  assert.match(ambiguous.stderr, /多个 profile/)
  assert.match(ambiguous.stderr, /--profile/)

  const chosen = runTool(['--all', '--dry-run', '--profile', 'desktop', '--dsh-home', home])
  assert.equal(chosen.status, 0, chosen.stderr)
  assert.match(chosen.stdout, /deepseek-account\/deepseek-flash/)
  assert.deepEqual(await fsp.readFile(log.file), log.buffer)

  const emptyHome = await tempDir(t)
  const missing = runTool(['--all', '--dry-run', '--dsh-home', emptyHome])
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /agent-default-model/)
  assert.match(missing.stderr, /--profile/)
})

test(
  'model/selection written by the repair tool is readable by DSH session persistence',
  { skip: process.env.DSH_REPO ? false : 'set DSH_REPO to a DeepSeek Harness checkout' },
  async (t) => {
    const dshRepo = resolve(process.env.DSH_REPO)
    const requireFromDsh = createRequire(
      join(dshRepo, 'packages', 'session', 'session-persistence-jsonl', 'package.json'),
    )
    const { Context } = await import(pathToFileURL(requireFromDsh.resolve('@deepseek-ai/cordis')).href)
    const persistenceModule = await import(
      pathToFileURL(requireFromDsh.resolve('@deepseek-ai/dsh-session-persistence-jsonl')).href
    )
    const sessionModule = await import(
      pathToFileURL(requireFromDsh.resolve('@deepseek-ai/dsh-session')).href
    )

    const home = await tempDir(t)
    const sessionsRoot = join(home, 'sessions')
    await fsp.mkdir(sessionsRoot, { recursive: true })
    const id = 'session-99999999-9999-9999-9999-999999999999'
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 1,
        time: 2,
        data: {
          id: 'one-turn-user',
          role: 'user',
          content: [{ type: 'text', text: 'hi' }],
          source: { kind: 'user' },
        },
        surfaceOp: 'append',
      },
      { type: 'step/start', seq: 2, time: 3, data: { turn: 1, step: 1 } },
      {
        type: 'assistant/message',
        seq: 3,
        time: 4,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'one-turn-assistant',
            role: 'assistant',
            content: [{ type: 'text', text: 'hello' }],
            source: { kind: 'model', provider: 'mock', model: 'mock' },
          },
          stream: [
            { type: 'chunk', time: 3, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
            { type: 'text-chunks', time0: 3, index: 0, dt: [], texts: ['hello'] },
            {
              type: 'chunk',
              time: 4,
              chunk: { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } },
            },
            { type: 'chunk', time: 4, chunk: { type: 'finish', reason: { kind: 'stop' } } },
          ],
        },
        surfaceOp: 'append',
      },
      { type: 'step/end', seq: 4, time: 5, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 5, time: 6, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const writer = new Context()
    const writerFiber = await writer.plugin(persistenceModule, { root: sessionsRoot, compression: 'zstd' })
    const writeHandle = await writer.sessionPersistence.create({
      version: sessionModule.SESSION_FORMAT_VERSION,
      id,
      createdAt: 1000,
      isSeeded: false,
      cwd: '/work',
    })
    await writeHandle.append(events)
    await writeHandle.flush()
    await writeHandle.close()
    await writerFiber.dispose()

    const repaired = runTool([
      '--all',
      '--provider',
      ROUTE.provider,
      '--model',
      ROUTE.model,
      '--effort',
      ROUTE.reasoningEffort,
      '--dsh-home',
      home,
    ])
    assert.equal(repaired.status, 0, repaired.stderr)

    const reader = new Context()
    const readerFiber = await reader.plugin(persistenceModule, { root: sessionsRoot, compression: 'zstd' })
    const readHandle = await reader.sessionPersistence.open(id, 'read')
    const read = await readHandle.read()
    await readHandle.close()
    await readerFiber.dispose()
    assert.deepEqual(read.events.at(-1).data, ROUTE)
    assert.equal(read.events.at(-1).type, 'model/selection')
    assert.equal(read.events.length, events.length + 1)
  },
)
