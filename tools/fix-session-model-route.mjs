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
 *
 * Options:
 *   --session <id>   one session id (the `session-…` directory name or its uuid)
 *   --all            every session log under <dsh-home>/sessions
 *   --provider, --model  route to write; when omitted they are read from
 *                        <dsh-home>/profiles/web/cordis.patch.yml (agent-default-model)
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
  node tools/fix-session-model-route.mjs --all [--provider <p> --model <m>] [--dry-run]

Run it with DSH fully closed (or at least with the target session idle): the
session log admits one writer at a time. Restart DSH afterwards so the model
picker and the cached projection reload from the log.
`

function parseArgs(argv) {
  const options = { session: null, all: false, provider: '', model: '', effort: '', dshHome: '', dryRun: false, help: false }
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

/** Read the agent-default-model route out of the profile patch, without a YAML parser. */
async function routeFromProfile(dshHome) {
  const candidates = [
    join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
    join(dshHome, 'cordis.patch.yml'),
  ]
  for (const file of candidates) {
    let text
    try {
      text = await fsp.readFile(file, 'utf8')
    } catch {
      continue
    }
    const lines = text.split(/\r?\n/)
    let inside = false
    let provider = ''
    let model = ''
    let effort = ''
    for (const line of lines) {
      const entry = /^\s*-\s+id:\s*(\S+)\s*$/.exec(line)
      if (entry) {
        inside = entry[1] === 'agent-default-model'
        continue
      }
      if (!inside) continue
      const field = /^\s+(provider|model|reasoningEffort):\s*(\S+)\s*$/.exec(line)
      if (!field) continue
      if (field[1] === 'provider') provider = field[2].replace(/^['"]|['"]$/g, '')
      if (field[1] === 'model') model = field[2].replace(/^['"]|['"]$/g, '')
      if (field[1] === 'reasoningEffort') effort = field[2].replace(/^['"]|['"]$/g, '')
    }
    if (provider && model) return { provider, model, ...(effort ? { reasoningEffort: effort } : {}), source: file }
  }
  return null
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
  let lastSeq = 0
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
  const tail = parseEvents(after).at(-1)
  if (!tail || tail.type !== 'model/selection') throw new Error(`verification failed for ${file}`)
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
    route = await routeFromProfile(dshHome)
    if (!route) throw new Error('no --provider/--model given and agent-default-model is not configured')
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
