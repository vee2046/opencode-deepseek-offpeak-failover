// 两个插件之间的握手通道。
//
// OpenCode 的插件存储按 `plugin:<id>:` 命名空间隔离，watchdog 和本插件互相读不到
// 对方的 kv，所以这里用共享目录下的两个 JSON 文件通信。写入一律 tmp + rename，
// 保证读取方永远看到完整内容。
//
// - quota-watchdog-status.json：watchdog 每轮轮询后写，本插件只读
// - deepseek-handover.json：本插件写，watchdog 只读（expiresAt 让崩溃自动失效）

import { homedir } from "node:os"
import { join } from "node:path"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"

export const DATA_DIR = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share", "opencode")
export const WATCHDOG_FILE = join(DATA_DIR, "quota-watchdog-status.json")
export const HANDOVER_FILE = join(DATA_DIR, "deepseek-handover.json")

export type WatchdogSnapshot = {
  mode: "ok" | "paused" | "disabled"
  pauseCause: "threshold" | "quota-error" | null
  pausedWindow: string | null
  worstPercentRemaining: number | null
  /** 因额度被中断、尚未续跑的会话 */
  stoppedSessionIDs: string[]
  resumeQueue: string[]
  /** 任务队列派发时切到 DeepSeek 的会话及其原模型 */
  queueSessions?: Array<{ sessionID: string; originalModel: { providerID: string; id: string } | null }>
  heartbeatAt: number
  updatedAt: number
}

export type HandoverSession = {
  sessionID: string
  originalModel: { providerID: string; id: string } | null
  handoverAt: number
}

export type HandoverFile = {
  active: boolean
  sessions: HandoverSession[]
  enteredAt: number | null
  /** 租约：本插件每轮刷新，过期后 watchdog 视为接管已失效 */
  expiresAt: number
  reason: string
  /** 接管目标模型（watchdog 在闲时接管期间据此切换任务队列的目标会话） */
  targetModel?: { providerID: string; id: string } | null
}

export const INACTIVE_HANDOVER: HandoverFile = { active: false, sessions: [], enteredAt: null, expiresAt: 0, reason: "idle" }

export async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    const text = await readFile(file, "utf8")
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true })
  // A pid alone collides when several plugin instances tick at once, so the
  // temp name needs a random suffix.
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  await rename(temp, file)
}

export async function readWatchdog(): Promise<{ snapshot?: WatchdogSnapshot; ageMs: number }> {
  const snapshot = await readJson<WatchdogSnapshot>(WATCHDOG_FILE)
  if (!snapshot) return { snapshot: undefined, ageMs: Number.POSITIVE_INFINITY }
  const stamp = typeof snapshot.updatedAt === "number" ? snapshot.updatedAt : 0
  return { snapshot, ageMs: Date.now() - stamp }
}

export async function readHandover(): Promise<{ handover?: HandoverFile; fresh: boolean }> {
  const handover = await readJson<HandoverFile>(HANDOVER_FILE)
  if (!handover) return { handover: undefined, fresh: false }
  const fresh = handover.active === true && typeof handover.expiresAt === "number" && handover.expiresAt > Date.now()
  return { handover, fresh }
}

export function handoverHoldsSession(handover: HandoverFile | undefined, sessionID: string): boolean {
  if (!handover || handover.active !== true) return false
  if (typeof handover.expiresAt !== "number" || handover.expiresAt <= Date.now()) return false
  return (handover.sessions ?? []).some((item) => item.sessionID === sessionID)
}

export async function writeHandover(handover: HandoverFile): Promise<void> {
  await writeJsonAtomic(HANDOVER_FILE, handover)
}
