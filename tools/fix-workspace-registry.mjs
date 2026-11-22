// 修复工作区注册表（workspace.json）里的脏数据。
// 必须在 DSH 完全退出后运行。
//
// 用法：node fix-workspace-registry.mjs [--dry]
//
// 处理：
//   - workspaceIds 与 workspaces 表不一致（缺项/多项/重复）
//   - 同一个 sessionId 出现在多个工作区（保留 cwd 匹配的那个，其次保留第一个）
//   - sessionIds 缺少 `session-` 前缀、但真实目录存在带前缀的会话
//   - 已归档会话同时被某个工作区登记（活跃优先，从归档集合移除）
//   - 已置顶但已归档/不存在的会话
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const DRY = process.argv.includes('--dry')
const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const REGISTRY = path.join(HOME, 'storages', 'workspace.json')
const SESSIONS = path.join(HOME, 'sessions')
const TRASH = path.join(HOME, 'trash')

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`用法：node fix-workspace-registry.mjs [--dry] [--help]

修复 DSH 的工作区登记表（workspace.json），必须在 DSH 完全退出后运行。

环境变量：
  DSH_HOME   DSH 数据目录；默认 Windows: %USERPROFILE%\\.dsh，macOS/Linux: ~/.dsh

选项：
  --dry      只预览，不写回
  --help     显示本说明

修复内容：
  - workspaceIds 与 workspaces 表不一致（缺项 / 多项 / 重复）
  - 同一个 sessionId 同时登记在多个工作区（保留 cwd 匹配的工作区，否则保留第一个）
  - 缺少 session- 前缀但真实会话目录存在的引用
  - 归档集合与活跃工作区冲突
  - 置顶集合里的重复 / 已归档 / 不存在会话

安全：
  - 写回前把原 workspace.json 备份到 <DSH_HOME>/trash/workspace-registry-<时间>.json
  - 先用 --dry 预览；确认后去掉 --dry 再运行
  - 只打印警告、不会删除缺失的会话引用
  - 不会自动执行；DSH 已无法启动时必须手动运行本脚本`)
  process.exit(0)
}

function norm(value) {
  const resolved = path.resolve(String(value ?? ''))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function frameLength(buffer, offset) {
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

/** 扫描 sessions/ 下的会话目录，返回 id 集合与 id→cwd 映射（读不到 header 时 cwd 为 null）。 */
function scanSessions() {
  const ids = new Set()
  const cwdById = new Map()
  if (!fs.existsSync(SESSIONS)) return { ids, cwdById }
  for (const project of fs.readdirSync(SESSIONS, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const projectDir = path.join(SESSIONS, project.name)
    for (const session of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue
      ids.add(session.name)
      const log = path.join(projectDir, session.name, 'session.v4.jsonl.zstd')
      if (!fs.existsSync(log)) continue
      try {
        const buffer = fs.readFileSync(log)
        const length = frameLength(buffer, 0)
        const text = zlib.zstdDecompressSync(buffer.subarray(0, length)).toString('utf8')
        const header = JSON.parse(text.split('\n')[0])
        if (typeof header.cwd === 'string') cwdById.set(session.name, header.cwd)
      } catch {
        /* 读不到 header 时按“未知 cwd”处理，不阻断其它修复 */
      }
    }
  }
  return { ids, cwdById }
}

if (!fs.existsSync(REGISTRY)) {
  console.log(`没有找到工作区注册表：${REGISTRY}`)
  process.exit(0)
}
let doc
try {
  doc = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'))
} catch (error) {
  console.error(`workspace.json 不是合法 JSON，拒绝修改：${error.message}`)
  process.exit(1)
}
if (!doc || typeof doc !== 'object' || !doc.global || !doc.tables || typeof doc.tables.workspaces !== 'object') {
  console.error('workspace.json 结构不符合预期（缺少 global / tables.workspaces），拒绝修改')
  process.exit(1)
}
const global = doc.global
const table = doc.tables.workspaces
const { ids: sessionIds, cwdById } = scanSessions()
const changes = []
const warnings = []

function report(message) {
  changes.push(message)
}

// 1) 工作区 order 与表互相对齐
const tableIds = Object.keys(table)
const beforeOrder = Array.isArray(global.workspaceIds) ? global.workspaceIds.map(String) : []
const orderIds = []
const seenOrder = new Set()
for (const id of beforeOrder) {
  if (seenOrder.has(id)) {
    report(`workspaceIds 里有重复项：${id}`)
    continue
  }
  if (!table[id]) {
    report(`workspaceIds 引用了不存在的表项：${id}`)
    continue
  }
  seenOrder.add(id)
  orderIds.push(id)
}
for (const id of tableIds) {
  if (seenOrder.has(id)) continue
  report(`表里有工作区不在 workspaceIds 顺序里，已追加：${id}`)
  orderIds.push(id)
  seenOrder.add(id)
}
if (JSON.stringify(orderIds) !== JSON.stringify(beforeOrder)) {
  global.workspaceIds = orderIds
}

// 2) 同一 sessionId 只保留一个工作区
const owner = new Map() // sessionId -> workspaceId
for (const workspaceId of orderIds) {
  const workspace = table[workspaceId]
  if (!workspace || !Array.isArray(workspace.sessionIds)) continue
  const deduped = []
  const seen = new Set()
  for (const raw of workspace.sessionIds) {
    let id = String(raw)
    if (seen.has(id)) {
      report(`工作区 ${workspaceId} 内重复登记会话：${id}`)
      continue
    }
    // 3) 缺前缀、但真实目录是带前缀的会话
    if (!sessionIds.has(id) && sessionIds.has(`session-${id}`)) {
      report(`工作区 ${workspaceId} 的会话 id 缺少 session- 前缀，已纠正：${id} -> session-${id}`)
      id = `session-${id}`
    }
    const existingOwner = owner.get(id)
    if (existingOwner && existingOwner !== workspaceId) {
      const expected = cwdById.get(id)
      const keepCurrent = expected !== undefined && norm(expected) === norm(workspace.path)
      if (keepCurrent) {
        report(`会话 ${id} 同时登记在 ${existingOwner} 和 ${workspaceId}；按 cwd 保留当前工作区`)
        const previous = table[existingOwner]
        if (previous && Array.isArray(previous.sessionIds)) {
          previous.sessionIds = previous.sessionIds.filter((value) => String(value) !== id)
        }
      } else {
        report(`会话 ${id} 同时登记在 ${existingOwner} 和 ${workspaceId}；保留第一个`)
        continue
      }
    }
    owner.set(id, workspaceId)
    deduped.push(id)
    seen.add(id)
  }
  if (JSON.stringify(deduped) !== JSON.stringify(workspace.sessionIds.map(String))) {
    workspace.sessionIds = deduped
  }
  for (const id of deduped) {
    if (!sessionIds.has(id)) warnings.push(`工作区 ${workspaceId} 登记的会话不存在：${id}`)
  }
}

// 4) 归档集合与活跃登记冲突
const active = new Set()
for (const workspaceId of global.workspaceIds ?? []) {
  const workspace = table[workspaceId]
  for (const id of workspace?.sessionIds ?? []) active.add(String(id))
}
if (Array.isArray(global.archivedSessionIds)) {
  const archived = []
  const seen = new Set()
  for (const raw of global.archivedSessionIds) {
    const id = String(raw)
    if (seen.has(id)) {
      report(`归档集合里有重复项：${id}`)
      continue
    }
    seen.add(id)
    if (active.has(id)) {
      report(`会话 ${id} 同时处于归档和活跃工作区，已从归档移除`)
      continue
    }
    archived.push(id)
  }
  global.archivedSessionIds = archived
}

// 5) 置顶集合：去掉已归档/不存在的会话
if (Array.isArray(global.pinnedSessionIds)) {
  const archived = new Set((global.archivedSessionIds ?? []).map(String))
  const pinned = []
  const seen = new Set()
  for (const raw of global.pinnedSessionIds) {
    const id = String(raw)
    if (seen.has(id)) {
      report(`置顶集合里有重复项：${id}`)
      continue
    }
    seen.add(id)
    if (archived.has(id)) {
      report(`会话 ${id} 同时置顶和归档，已从置顶移除`)
      continue
    }
    if (!sessionIds.has(id)) {
      warnings.push(`置顶的会话不存在，已从置顶移除：${id}`)
      continue
    }
    pinned.push(id)
  }
  global.pinnedSessionIds = pinned
}

if (warnings.length > 0) {
  console.log('警告：')
  for (const warning of warnings) console.log(`  - ${warning}`)
}
if (changes.length === 0) {
  console.log('没有发现需要修复的脏数据')
  process.exit(0)
}
console.log(`发现 ${changes.length} 处问题：`)
for (const change of changes) console.log(`  - ${change}`)
if (DRY) {
  console.log('dry-run：未改动')
  process.exit(0)
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
fs.mkdirSync(TRASH, { recursive: true })
const backup = path.join(TRASH, `workspace-registry-${stamp}.json`)
fs.copyFileSync(REGISTRY, backup)
const temp = `${REGISTRY}.tmp`
fs.writeFileSync(temp, JSON.stringify(doc, null, 2))
fs.renameSync(temp, REGISTRY)
console.log(`已修复并写回；备份：${backup}`)
