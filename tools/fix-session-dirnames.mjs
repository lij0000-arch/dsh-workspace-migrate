// 修复「会话目录名与 DSH projectKey 不一致」的历史问题。
// 0.10.2 及更早版本在 / 开头的路径（Linux/macOS）上改路径时，可能多写一个前导 -，
// DSH 启动会把日志判成 corrupt session log。本脚本按 header.cwd 重新计算目录名并移正。
// 必须在 DSH 完全退出后运行。
//
// 用法：node fix-session-dirnames.mjs [--dry]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const DRY = process.argv.includes('--dry')
const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const SESSIONS = path.join(HOME, 'sessions')
const TRASH = path.join(HOME, 'trash')

/** 与 @deepseek-ai/dsh-session-persistence-jsonl 的 projectKey() 逐字节一致。 */
function projectKey(cwd) {
  const raw = String(cwd)
  if (raw.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

function frameLength(buf, off) {
  let p = off + 4
  const d = buf[p]
  p += 1
  const fcsFlag = d >> 6
  const single = (d >> 5) & 1
  const checksum = (d >> 2) & 1
  const dictFlag = d & 3
  if (!single) p += 1
  p += [0, 1, 2, 4][dictFlag]
  p += fcsFlag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][fcsFlag]
  for (;;) {
    const h = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)
    p += 3
    const last = h & 1
    const type = (h >> 1) & 3
    const size = h >>> 3
    p += type === 1 ? 1 : size
    if (last) break
  }
  if (checksum) p += 4
  return p - off
}

function readHeader(file) {
  const buf = fs.readFileSync(file)
  const len = frameLength(buf, 0)
  const text = zlib.zstdDecompressSync(buf.subarray(0, len)).toString('utf8')
  return JSON.parse(text.split('\n')[0])
}

if (!fs.existsSync(SESSIONS)) {
  console.log(`没有会话目录：${SESSIONS}`)
  process.exit(0)
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backupDir = path.join(TRASH, `session-dirname-fix-${stamp}`)
const moves = []
let scanned = 0
let skipped = 0

for (const project of fs.readdirSync(SESSIONS, { withFileTypes: true })) {
  if (!project.isDirectory()) continue
  const projectDir = path.join(SESSIONS, project.name)
  for (const session of fs.readdirSync(projectDir, { withFileTypes: true })) {
    if (!session.isDirectory()) continue
    const sessionDir = path.join(projectDir, session.name)
    const log = path.join(sessionDir, 'session.v4.jsonl.zstd')
    if (!fs.existsSync(log)) continue
    scanned += 1
    let header
    try {
      header = readHeader(log)
    } catch {
      skipped += 1
      continue
    }
    const cwd = header.cwd
    if (typeof cwd !== 'string' || cwd.length === 0) {
      skipped += 1
      continue
    }
    const expected = projectKey(cwd)
    if (path.basename(projectDir) === expected) continue
    moves.push({ id: session.name, from: projectDir, to: path.join(SESSIONS, expected), cwd })
  }
}

console.log(`扫描 ${scanned} 个会话，发现 ${moves.length} 个目录名不一致${skipped ? `，跳过 ${skipped} 个无法解析的日志` : ''}`)
for (const move of moves) {
  console.log(`  ${move.id}: ${path.basename(move.from)} -> ${path.basename(move.to)}`)
}

if (DRY) {
  console.log('dry-run：未改动')
  process.exit(0)
}
if (moves.length === 0) {
  console.log('没有需要修复的目录')
  process.exit(0)
}

fs.mkdirSync(backupDir, { recursive: true })
const manifest = []
for (const move of moves) {
  fs.mkdirSync(move.to, { recursive: true })
  const target = path.join(move.to, move.id)
  if (fs.existsSync(target)) {
    console.log(`  跳过（目标已存在）：${target}`)
    continue
  }
  fs.renameSync(path.join(move.from, move.id), target)
  manifest.push({ id: move.id, from: path.join(move.from, move.id), to: target, cwd: move.cwd })
}
fs.writeFileSync(path.join(backupDir, 'MANIFEST.json'), JSON.stringify({ createdAt: new Date().toISOString(), moves: manifest }, null, 2))
console.log(`已修复 ${manifest.length} 个会话目录；改动记录：${path.join(backupDir, 'MANIFEST.json')}`)
