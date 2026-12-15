#!/usr/bin/env node
/**
 * Point an already-imported session at this machine's model route.
 *
 * The migration bundle carries session logs but never credentials. A session
 * exported from another machine therefore keeps the provider it used there
 * (typically `deepseek-official`); on the target that route may have no API
 * key, so the first message fails with an auth or transport error even though
 * the import itself succeeded.
 *
 * The fix is the same one the plugin now applies on import: append one
 * `model/selection` event to the session log. The host folds it into the
 * modelSelection projection, so the model picker and the next request use the
 * local route. The log is append-only and the event is a normal durable event,
 * so nothing is rewritten or lost.
 *
 * Usage:
 *   node tools/fix-session-model-route.mjs --session <session-id> --provider deepseek-account --model deepseek-flash
 *   node tools/fix-session-model-route.mjs --all --provider deepseek-account --model deepseek-flash [--effort high]
 *   node tools/fix-session-model-route.mjs --all --dry-run           # show what would change
 *   node tools/fix-session-model-route.mjs --all --profile desktop   # read this profile's default
 *
 * Options:
 *   --session <id>   one session id (the `session-…` directory name or its uuid)
 *   --all            every session log under <dsh-home>/sessions
 *   --provider, --model  route to write; when omitted they are read from
 *                        <dsh-home>/profiles/<name>/cordis.patch.yml
 *                        (agent-default-model). Without --profile every profile
 *                        is scanned; if their defaults disagree, pass --profile.
 *   --profile <name> profile whose cordis.patch.yml supplies the default route
 *                    (desktop / web / whichever profile DSH uses)
 *   --effort <id>    optional reasoning effort (off/low/high/max)
 *   --dsh-home <p>   harness home (default: $DSH_HOME or ~/.dsh)
 *   --dry-run        report only, write nothing
 *   -h, --help
 *
 * Exit codes: 0 done (or nothing to do), 1 usage/IO error, 2 no session matched.
 */
import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const HELP = `Point imported sessions at this machine's model route.

  node tools/fix-session-model-route.mjs --session <id> --provider <p> --model <m> [--effort <e>]
  node tools/fix-session-model-route.mjs --all [--profile <name>] [--provider <p> --model <m>] [--dry-run]

Without --provider/--model the agent-default-model route is read from the
profile's cordis.patch.yml. --profile picks desktop, web, or another profile;
without it every profile is scanned and an ambiguous result is reported.

Run it with DSH fully closed (or at least with the target session idle): the
session log admits one writer at a time. Restart DSH afterwards so the model
picker and the cached projection reload from the log.
`

function parseArgs(argv) {
  const options = { session: null, all: false, provider: '', model: '', effort: '', profile: '', dshHome: '', dryRun: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (index >= argv.length) throw new Error(`${arg} needs a value`)
      return argv[index]
    }
    switch (arg) {
      case '--session': options.session = next(); break
      case '--all': options.all = true; break
      case '--provider': options.provider = next(); break
      case '--model': options.model = next(); break
      case '--effort': options.effort = next(); break
      case '--profile': options.profile = next(); break
      case '--dsh-home': options.dshHome = next(); break
      case '--dry-run': options.dryRun = true; break
      case '-h':
      case '--help': options.help = true; break
      default: throw new Error(`unknown option ${arg}`)
    }
  }
  return options
}

function dshHomeOf(options) {
  return options.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** Read the last configured agent-default-model entry without a YAML parser. */
function parseAgentDefaultModel(text, source) {
  const entries = []
  let current = null
  for (const line of text.split(/\r?\n/)) {
    const entry = /^\s*-\s+id:\s*['"]?([^'"\s#]+)['"]?\s*$/.exec(line)
    if (entry) {
      if (current && current.provider && current.model) entries.push(current)
      current = entry[1] === 'agent-default-model' ? { provider: '', model: '', effort: '' } : null
      continue
    }
    if (!current) continue
    const field = /^\s+(provider|model|reasoningEffort):\s*(.+?)\s*$/.exec(line)
    if (!field) continue
    let value = field[2]
    if (!value.startsWith('"') && !value.startsWith("'")) value = value.replace(/\s+#.*$/, '')
    value = value.replace(/^['"]|['"]$/g, '').trim()
    if (field[1] === 'provider') current.provider = value
    if (field[1] === 'model') current.model = value
    if (field[1] === 'reasoningEffort') current.effort = value
  }
  if (current && current.provider && current.model) entries.push(current)
  const last = entries.at(-1)
  if (!last) return null
  return {
    provider: last.provider,
    model: last.model,
    ...(last.effort ? { reasoningEffort: last.effort } : {}),
    source,
  }
}

async function routeFromFile(file) {
  let text
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch {
    return null
  }
  return parseAgentDefaultModel(text, file)
}

async function profileNames(dshHome) {
  const root = join(dshHome, 'profiles')
  let entries = []
  try {
    entries = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => {
      // Keep the historical web-first order when it is not ambiguous.
      if (a === 'web') return -1
      if (b === 'web') return 1
      if (a === 'desktop') return -1
      if (b === 'desktop') return 1
      return a.localeCompare(b)
    })
}

/** Resolve the default route from the selected profile, or from all profiles. */
async function routeFromProfile(dshHome, profile) {
  const rootFile = join(dshHome, 'cordis.patch.yml')
  if (profile) {
    const profileFile = join(dshHome, 'profiles', profile, 'cordis.patch.yml')
    const fromProfile = await routeFromFile(profileFile)
    if (fromProfile) return fromProfile
    const fromRoot = await routeFromFile(rootFile)
    if (fromRoot) return fromRoot
    throw new Error(
      `profile「${profile}」没有 agent-default-model 默认模型配置（已检查：\n`
      + `  - ${profileFile}\n  - ${rootFile}）\n`
      + '请确认 --profile 名称，或用 --provider/--model 显式指定。',
    )
  }
  const files = []
  for (const name of await profileNames(dshHome)) {
    files.push({ profile: name, file: join(dshHome, 'profiles', name, 'cordis.patch.yml') })
  }
  files.push({ profile: '根目录', file: rootFile })
  const found = []
  for (const candidate of files) {
    const route = await routeFromFile(candidate.file)
    if (route) found.push({ ...route, profile: candidate.profile })
  }
  if (found.length === 0) {
    throw new Error(
      '未找到 agent-default-model 默认模型配置（已检查：\n'
      + files.map((candidate) => `  - ${candidate.file}`).join('\n')
      + '\n）\n请用 --profile <name> 指定 profile（如 desktop / web），或用 --provider/--model 显式指定。',
    )
  }
  const routes = new Map(
    found.map((route) => [`${route.provider}/${route.model}/${route.reasoningEffort ?? ''}`, route]),
  )
  if (routes.size > 1) {
    throw new Error(
      '多个 profile 配置了不同的默认模型，无法自动判断：\n'
      + found
        .map((route) => `  - ${route.profile}: ${route.provider}/${route.model}${route.reasoningEffort ? ` (${route.reasoningEffort})` : ''}`)
        .join('\n')
      + '\n请用 --profile <name> 指定，或用 --provider/--model 显式指定。',
    )
  }
  return found[0]
}

/** Length of one concatenated zstd frame, mirroring the plugin's decoder. */
function zstdFrameLength(buffer, offset) {
  if (buffer.readUInt32LE(offset) !== 0xFD2FB528) throw new Error('not a zstd frame')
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

/** Last effective route, matching the host's modelSelection fold. */
function recordedRoute(events) {
  let lastUsed = null
  let pending = null
  for (const event of events) {
    const type = event && typeof event.type === 'string' ? event.type : ''
    if (type === 'model/selection') {
      const data = event.data
      if (data && typeof data.provider === 'string' && typeof data.model === 'string') {
        pending = { provider: data.provider, model: data.model }
      }
      continue
    }
    if (type !== 'request/header') continue
    const config = event.data && event.data.header ? event.data.header.config : null
    if (!config || typeof config.provider !== 'string' || typeof config.model !== 'string') continue
    lastUsed = { provider: config.provider, model: config.model }
    if (pending && pending.provider === lastUsed.provider && pending.model === lastUsed.model) pending = null
  }
  return pending ?? lastUsed
}

function parseEvents(text) {
  const events = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      /* trailing partial line: ignore */
    }
  }
  return events
}

async function findSessionLogs(dshHome, wanted) {
  const root = join(dshHome, 'sessions')
  const found = []
  let projects = []
  try {
    projects = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let entries = []
    try {
      entries = await fsp.readdir(join(root, project.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const id = entry.name
      if (wanted && id !== wanted && id !== `session-${wanted}` && !id.endsWith(wanted)) continue
      const dir = join(root, project.name, entry.name)
      let files = []
      try {
        files = await fsp.readdir(dir)
      } catch {
        continue
      }
      const log = files.filter((name) => name.endsWith('.jsonl.zstd')).sort().at(-1)
        ?? files.filter((name) => name.endsWith('.jsonl')).sort().at(-1)
      if (log) found.push({ id, file: join(dir, log) })
    }
  }
  return found
}

async function fixOne(file, route, dryRun) {
  // The event payload is a strict union: only provider/model/reasoningEffort may
  // appear, so the caller's diagnostic fields (source) never reach the log.
  const selection = {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
  }
  const original = await fsp.readFile(file)
  const compressed = file.endsWith('.zstd')
  const text = compressed ? decodeLog(original) : original.toString('utf8')
  const events = parseEvents(text)
  const recorded = recordedRoute(events)
  const same = recorded !== null && recorded.provider === selection.provider && recorded.model === selection.model
  if (same) {
    return { changed: false, recorded, reason: 'already on this route' }
  }
  let lastSeq = -1
  for (const event of events) {
    const seq = Number(event && event.seq)
    if (Number.isFinite(seq) && seq > lastSeq) lastSeq = seq
  }
  const appended = { type: 'model/selection', seq: lastSeq + 1, time: Date.now(), data: selection }
  if (dryRun) {
    return { changed: true, recorded, appended, reason: 'would append' }
  }
  const newline = text.endsWith('\n') || text.length === 0 ? '' : '\n'
  const payload = Buffer.from(`${newline}${JSON.stringify(appended)}\n`, 'utf8')
  const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
  await fsp.copyFile(file, backup)
  if (compressed) {
    await fsp.writeFile(file, Buffer.concat([original, zstdCompressSync(payload)]))
  } else {
    await fsp.appendFile(file, payload)
  }
  // Verify the result decodes and the new event is last.
  const after = compressed ? decodeLog(await fsp.readFile(file)) : (await fsp.readFile(file)).toString('utf8')
  const afterEvents = parseEvents(after)
  const tail = afterEvents.at(-1)
  const sameSelection = tail
    && tail.type === 'model/selection'
    && tail.seq === appended.seq
    && tail.data
    && tail.data.provider === selection.provider
    && tail.data.model === selection.model
    && (tail.data.reasoningEffort ?? '') === (selection.reasoningEffort ?? '')
    && Object.keys(tail.data).every((key) => key === 'provider' || key === 'model' || key === 'reasoningEffort')
  if (!sameSelection || afterEvents.length !== events.length + 1) {
    throw new Error(`verification failed for ${file}`)
  }
  return { changed: true, recorded, appended, backup, reason: 'appended model/selection' }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(HELP)
    return 0
  }
  if (!options.session && !options.all) throw new Error('pass --session <id> or --all')
  const dshHome = dshHomeOf(options)
  let route = null
  if (options.provider && options.model) {
    route = {
      provider: options.provider,
      model: options.model,
      ...(options.effort ? { reasoningEffort: options.effort } : {}),
      source: 'command line',
    }
  } else {
    route = await routeFromProfile(dshHome, options.profile)
  }
  const logs = await findSessionLogs(dshHome, options.session)
  if (logs.length === 0) {
    process.stderr.write(`no session log matched under ${join(dshHome, 'sessions')}\n`)
    return 2
  }
  process.stdout.write(`route: ${route.provider}/${route.model}${route.reasoningEffort ? ` (${route.reasoningEffort})` : ''} — from ${route.source}\n`)
  let changed = 0
  for (const { id, file } of logs) {
    try {
      const result = await fixOne(file, route, options.dryRun)
      if (result.changed) {
        changed += 1
        const before = result.recorded ? `${result.recorded.provider}/${result.recorded.model}` : '(none)'
        process.stdout.write(`  ${id}: ${before} -> ${route.provider}/${route.model}${options.dryRun ? ' [dry-run]' : ''}\n`)
        if (result.backup) process.stdout.write(`    backup: ${basename(result.backup)}\n`)
      } else {
        process.stdout.write(`  ${id}: unchanged (${result.reason})\n`)
      }
    } catch (error) {
      process.stderr.write(`  ${id}: FAILED — ${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  process.stdout.write(`${options.dryRun ? 'would change' : 'changed'} ${changed} of ${logs.length} session(s).\n`)
  if (changed > 0 && !options.dryRun) {
    process.stdout.write('Restart DSH (fully) so the model picker and cached projection reload from the log.\n')
  }
  return 0
}

main().then((code) => process.exit(code)).catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
