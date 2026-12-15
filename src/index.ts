/**
 * DeepSeek 闲时接管插件（watchdog 的"补丁插件"）。
 *
 * 场景：MiniMax 订阅额度用完、watchdog 已经暂停任务时，如果此刻正值 DeepSeek
 * 闲时（半价），把被停会话切到 deepseek-flash 继续干；等 MiniMax 额度恢复、闲时
 * 结束、或用户手动关闭时，再把模型切回原样并交还驱动权。
 *
 * 唯一驱动者原则：额度暂停期间由本插件驱动会话，恢复后由 watchdog 续跑，两者不会
 * 同时给同一个会话发消息（靠 deepseek-handover.json 这个握手文件协调）。
 */
import { Plugin } from "@opencode/plugin"
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { computeOffPeak, formatWhen, isPeakAt, localParts, nextTransitionAt, type OffPeakInfo, type PeakWindow } from "./offpeak"
import { fetchBalance, type BalanceInfo } from "./balance"
import { readDeepSeekUsage, localDateKey, type DeepSeekUsage } from "./usage"
import {
  DATA_DIR,
  HANDOVER_FILE,
  INACTIVE_HANDOVER,
  readWatchdog,
  writeHandover,
  type HandoverFile,
  type WatchdogSnapshot,
} from "./protocol"
import { DeepSeekRpc, type FailoverSession, type FailoverStatus } from "./rpc"

const LOG_FILE = join(DATA_DIR, "deepseek-failover.log")
const STORAGE_KEY = "state"
/** Runtime takeover switch, written by the GUI/RPC and by the commands. */
const SWITCH_KEY = "switch"
const LEASE_MS = 90_000
const LEASE_VERSION = 1
const CONFIG_CANDIDATES = [
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "opencode.jsonc"),
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "opencode.json"),
]

type ModelRef = { providerID: string; id: string }

export type CompanionOptions = {
  /** 是否启用与 watchdog 的配合；false 时本插件退化为"只显示闲时与余额" */
  enabled?: boolean
  /** 已启用但检测不到 watchdog 时，是否尝试写入配置（需要重启生效） */
  autoInstall?: boolean
  /** watchdog 插件的本地路径或包名 */
  package?: string
  /** watchdog 的插件 id，默认 quota-watchdog */
  pluginID?: string
}

export type FailoverOptions = {
  enabled?: boolean
  /** 接管时使用的模型，格式 provider/modelID */
  targetModel?: string
  /** DeepSeek 凭据的 integration id */
  integrationID?: string
  /** 轮询间隔（毫秒） */
  pollMs?: number
  /** 余额刷新间隔（毫秒） */
  balancePollMs?: number
  /** 余额低于该值（元）时在界面提醒；只提醒，不阻止接管 */
  balanceWarnCny?: number
  /** 当日用量刷新间隔（毫秒） */
  usagePollMs?: number
  /** 美元兑人民币汇率，仅用于把 OpenCode 记录的美元成本换算成元展示 */
  usdToCny?: number
  /** OpenCode 数据库路径，默认 <数据目录>/opencode.db */
  usageDbFile?: string
  /** 接管后向被停会话发送的继续提示 */
  resumeText?: string
  /** watchdog 状态文件超过该时长未更新则视为不可用（毫秒） */
  watchdogStaleMs?: number
  /** 握手租约时长，每次轮询刷新（毫秒） */
  handoverLeaseMs?: number
  /** 峰时段（本地时间） */
  peakWindows?: PeakWindow[]
  /** 中国法定节假日 YYYY-MM-DD，全天按闲时处理 */
  holidayDates?: string[]
  /** 只记录不真正切换模型，用于演练 */
  dryRun?: boolean
  /** 与 watchdog 配合的配置 */
  companion?: CompanionOptions
}

type Options = Required<Omit<FailoverOptions, "peakWindows" | "holidayDates" | "companion">> &
  Pick<FailoverOptions, "peakWindows" | "holidayDates" | "companion">

type SessionEntry = {
  sessionID: string
  title?: string
  originalModel: ModelRef | null
  handoverAt: number
  promptedAt?: number
  lastError?: string
}

type WatchdogView = {
  paused: boolean
  pauseCause: string | null
  pausedWindow: string | null
  fresh: boolean
  ageMs: number | null
  snapshot?: WatchdogSnapshot
}

type State = {
  mode: "disabled" | "idle" | "armed" | "handover" | "draining"
  reason: string
  sessions: SessionEntry[]
  enteredAt?: number
  manualDisabled?: boolean
  /** Runtime takeover switch. Undefined means "never set" and falls back to !manualDisabled. */
  handoverEnabled?: boolean
  /** Take over even outside the DeepSeek off-peak windows (default false). */
  allowPeak?: boolean
  switchAppliedAt?: number
  lastError?: string
  lastBalance?: BalanceInfo
  lastUsage?: DeepSeekUsage
  lastOffPeak?: OffPeakInfo
  lastWatchdog?: { paused: boolean; pauseCause: string | null; pausedWindow: string | null; fresh: boolean; ageMs: number | null }
  companion?: { enabled: boolean; installed: boolean; note: string | null }
  installAttemptedAt?: number
  owner?: string
  ownerBeatAt?: number
  ownerVersion?: number
  updatedAt: number
}

type SessionInfo = {
  title?: string
  model?: { providerID?: string; id?: string }
  time?: { busy?: number; idle?: number }
}

function log(message: string): void {
  void (async () => {
    try {
      await mkdir(DATA_DIR, { recursive: true })
      await appendFile(LOG_FILE, `${new Date().toISOString()} [deepseek-failover] ${message}\n`, "utf8")
    } catch {
      // 日志失败不能影响主流程
    }
  })()
}

export default Plugin.define({
  id: "deepseek-failover",
  async setup(ctx) {
    const options: Options = {
      enabled: true,
      targetModel: "deepseek/deepseek-flash",
      integrationID: "deepseek",
      pollMs: 20_000,
      balancePollMs: 10 * 60_000,
      balanceWarnCny: 10,
      usagePollMs: 2 * 60_000,
      usdToCny: 7.2,
      usageDbFile: join(DATA_DIR, "opencode.db"),
      resumeText:
        "MiniMax 额度已用完，已由 DeepSeek 闲时接管。请从中断处继续完成刚才被暂停的任务，不要重复已完成的改动。",
      watchdogStaleMs: 5 * 60_000,
      handoverLeaseMs: 90_000,
      peakWindows: undefined,
      holidayDates: undefined,
      dryRun: false,
      companion: undefined,
      ...((ctx.options ?? {}) as FailoverOptions),
    }

    const instanceID = crypto.randomUUID()
    const target = parseModel(options.targetModel)
    const targetString = target ? `${target.providerID}/${target.id}` : options.targetModel
    let retired = false
    let timer: ReturnType<typeof setInterval> | undefined
    let cachedKey: { key: string; at: number } | undefined
    let rpcRegistration: Awaited<ReturnType<typeof registerRpc>> | undefined

    let state: State = {
      mode: "idle",
      reason: "启动中",
      sessions: [],
      updatedAt: Date.now(),
    }

    // ------------------------------------------------------------------
    // 基础工具
    // ------------------------------------------------------------------
    function clone<T>(value: T): T {
      return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T)
    }

    async function readState(): Promise<State | undefined> {
      try {
        return (await ctx.storage.get(STORAGE_KEY)) as State | undefined
      } catch {
        return undefined
      }
    }

    async function persist(): Promise<void> {
      state.updatedAt = Date.now()
      try {
        await ctx.storage.set(STORAGE_KEY, clone(state))
      } catch (error) {
        log(`persist failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // The switch lives in its own key so a standby instance (or a command served
    // by one) can flip it without racing the owner's whole state write. The owner
    // picks it up on its next tick.
    async function readSwitch(): Promise<
      { handoverEnabled: boolean; allowPeak?: boolean; at: number } | undefined
    > {
      try {
        return (await ctx.storage.get(SWITCH_KEY)) as
          | { handoverEnabled: boolean; allowPeak?: boolean; at: number }
          | undefined
      } catch {
        return undefined
      }
    }

    async function writeSwitch(enabled: boolean): Promise<void> {
      try {
        const prev = await readSwitch()
        await ctx.storage.set(SWITCH_KEY, {
          handoverEnabled: enabled,
          ...(prev && typeof prev.allowPeak === "boolean" ? { allowPeak: prev.allowPeak } : {}),
          at: Date.now(),
        })
      } catch (error) {
        log(`switch write failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    async function writeAllowPeak(enabled: boolean): Promise<void> {
      try {
        const prev = await readSwitch()
        const handoverEnabled =
          typeof prev?.handoverEnabled === "boolean" ? prev.handoverEnabled : state.handoverEnabled !== false
        await ctx.storage.set(SWITCH_KEY, { handoverEnabled, allowPeak: enabled, at: Date.now() })
      } catch (error) {
        log(`peak switch write failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    async function resolvedSwitch(): Promise<boolean> {
      const stored = await readSwitch()
      if (stored && typeof stored.handoverEnabled === "boolean") return stored.handoverEnabled
      if (typeof state.handoverEnabled === "boolean") return state.handoverEnabled
      return state.manualDisabled !== true
    }

    async function sleep(ms: number): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, ms))
    }

    async function ensureOwner(): Promise<boolean> {
      if (retired) return false
      let stored: State | undefined
      try {
        stored = await readState()
        const owner = stored?.owner
        const beat = stored?.ownerBeatAt ?? 0
        if (owner && owner !== instanceID && Date.now() - beat < LEASE_MS) {
          // Stand by: adopt the persisted view so a dormant instance still
          // renders correct data if its RPC handler is the one being called.
          state = { ...state, ...stored, owner }
          return false
        }
      } catch {
        // 读失败不能阻断
      }
      if (state.owner !== instanceID) {
        // Taking over: adopt the previous owner's session records before acting,
        // otherwise a takeover would forget which sessions are being driven.
        if (stored) state = { ...state, ...stored }
        state.owner = instanceID
      }
      state.ownerBeatAt = Date.now()
      state.ownerVersion = LEASE_VERSION
      await persist()
      // Several instances can start at once; a short re-read settles the race.
      await sleep(160)
      const check = await readState()
      return check?.owner === instanceID
    }

    async function resolveApiKey(): Promise<string | undefined> {
      if (cachedKey && Date.now() - cachedKey.at < 10 * 60_000) return cachedKey.key
      let key: string | undefined
      try {
        const connection = await ctx.integration.connection.active(options.integrationID)
        if (connection) {
          const value: unknown = await ctx.integration.connection.resolve(connection)
          if (typeof value === "string") key = value
          else if (value && typeof value === "object" && typeof (value as { key?: unknown }).key === "string") {
            key = (value as { key: string }).key
          }
        }
      } catch (error) {
        log(`credential lookup failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!key) {
        const fromEnv = process.env.DEEPSEEK_API_KEY
        if (typeof fromEnv === "string" && fromEnv.length > 0) key = fromEnv
      }
      if (!key) return undefined
      cachedKey = { key, at: Date.now() }
      return key
    }

    async function sessionInfo(sessionID: string): Promise<SessionInfo | undefined> {
      try {
        return (await ctx.session.get({ sessionID } as never)) as unknown as SessionInfo
      } catch {
        return undefined
      }
    }

    function modelString(model?: { providerID?: string; id?: string }): string | null {
      if (!model?.providerID || !model?.id) return null
      return `${model.providerID}/${model.id}`
    }

    function busy(info?: SessionInfo): boolean {
      const time = info?.time
      if (!time?.busy) return false
      return !time.idle || time.idle < time.busy
    }

    // ------------------------------------------------------------------
    // 握手文件
    // ------------------------------------------------------------------
    async function publishHandover(reason: string, allowQueue = false): Promise<void> {
      const active = state.mode === "handover" && state.sessions.length > 0
      if (!active && !allowQueue) {
        await writeHandover({ ...INACTIVE_HANDOVER, reason })
        return
      }
      const file: HandoverFile = {
        active: true,
        sessions: state.sessions.map((entry) => ({
          sessionID: entry.sessionID,
          originalModel: entry.originalModel,
          handoverAt: entry.handoverAt,
        })),
        enteredAt: state.enteredAt ?? Date.now(),
        expiresAt: Date.now() + options.handoverLeaseMs,
        targetModel: target ? { providerID: target.providerID, id: target.id } : null,
        reason,
      }
      await writeHandover(file)
    }

    // ------------------------------------------------------------------
    // watchdog 状态
    // ------------------------------------------------------------------
    async function classifyWatchdog(): Promise<WatchdogView> {
      const { snapshot, ageMs } = await readWatchdog()
      if (!snapshot) {
        return { paused: false, pauseCause: null, pausedWindow: null, fresh: false, ageMs: null }
      }
      const fresh = Number.isFinite(ageMs) && ageMs <= options.watchdogStaleMs
      const cause = snapshot.pauseCause ?? null
      const paused =
        fresh && snapshot.mode === "paused" && (cause === "threshold" || cause === "quota-error")
      return {
        paused,
        pauseCause: cause,
        pausedWindow: snapshot.pausedWindow ?? null,
        fresh,
        ageMs: Number.isFinite(ageMs) ? Math.max(0, Math.round(ageMs)) : null,
        snapshot,
      }
    }

    // ------------------------------------------------------------------
    // 接管 / 交还
    // ------------------------------------------------------------------
    async function beginHandover(view: WatchdogView): Promise<void> {
      const snapshot = view.snapshot
      const queueOriginals = new Map<string, { providerID: string; id: string } | null>(
        (snapshot?.queueSessions ?? []).map((entry) => [entry.sessionID, entry.originalModel ?? null] as const),
      )
      const targets = unique([
        ...(snapshot?.stoppedSessionIDs ?? []),
        ...(snapshot?.resumeQueue ?? []),
        ...(snapshot?.queueSessions ?? []).map((entry) => entry.sessionID),
      ])
      if (!target || targets.length === 0) {
        state.mode = "armed"
        state.reason = targets.length === 0 ? "MiniMax 已暂停，但没有需要接管的会话" : "目标模型配置无效"
        return
      }

      const entries: SessionEntry[] = []
      for (const sessionID of targets) {
        const info = await sessionInfo(sessionID)
        if (!info) {
          log(`skip ${sessionID}: session not found`)
          continue
        }
        const current = info.model
        const currentString = modelString(current)
        if (currentString === targetString) {
          // 上一次接管残留：模型已经在目标上，只补记录
          const queued = queueOriginals.has(sessionID)
          entries.push({
            sessionID,
            title: info.title,
            originalModel: queued ? (queueOriginals.get(sessionID) ?? null) : null,
            handoverAt: Date.now(),
            ...(queued ? { promptedAt: Date.now() } : {}),
          })
          continue
        }
        if (!current?.providerID || !current?.id) {
          log(`skip ${sessionID}: model unknown`)
          continue
        }
        try {
          if (!options.dryRun) {
            await ctx.session.switchModel({
              sessionID,
              model: { providerID: target.providerID, id: target.id },
            } as never)
          }
          entries.push({
            sessionID,
            title: info.title,
            originalModel: queueOriginals.get(sessionID) ?? { providerID: current.providerID, id: current.id },
            handoverAt: Date.now(),
            ...(queueOriginals.has(sessionID) ? { promptedAt: Date.now() } : {}),
          })
          log(`handover ${sessionID}: ${currentString} -> ${targetString}${options.dryRun ? " (dry run)" : ""}`)
        } catch (error) {
          log(`switch ${sessionID} to ${targetString} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      state.sessions = entries
      state.enteredAt = Date.now()
      state.mode = entries.length > 0 ? "handover" : "armed"
      state.reason =
        entries.length > 0
          ? `MiniMax 额度不足，已接管 ${entries.length} 个会话（DeepSeek 闲时）`
          : "MiniMax 额度不足，但没有可接管的会话"
    }

    async function reconcile(view: WatchdogView): Promise<void> {
      const snapshot = view.snapshot
      const queueOriginals = new Map<string, { providerID: string; id: string } | null>(
        (snapshot?.queueSessions ?? []).map((entry) => [entry.sessionID, entry.originalModel ?? null] as const),
      )
      const targets = unique([
        ...(snapshot?.stoppedSessionIDs ?? []),
        ...(snapshot?.resumeQueue ?? []),
        ...(snapshot?.queueSessions ?? []).map((entry) => entry.sessionID),
      ])
      const known = new Set(state.sessions.map((entry) => entry.sessionID))
      for (const sessionID of targets) {
        if (known.has(sessionID) || !target) continue
        const info = await sessionInfo(sessionID)
        if (!info?.model?.providerID || !info.model.id) continue
        if (modelString(info.model) === targetString) {
          if (queueOriginals.has(sessionID)) {
            state.sessions.push({
              sessionID,
              title: info.title,
              originalModel: queueOriginals.get(sessionID) ?? null,
              handoverAt: Date.now(),
              promptedAt: Date.now(),
            })
            log(`handover (queued) ${sessionID} -> ${targetString}`)
          }
          continue
        }
        try {
          if (!options.dryRun) {
            await ctx.session.switchModel({
              sessionID,
              model: { providerID: target.providerID, id: target.id },
            } as never)
          }
          state.sessions.push({
            sessionID,
            title: info.title,
            originalModel: queueOriginals.get(sessionID) ?? { providerID: info.model.providerID, id: info.model.id },
            handoverAt: Date.now(),
            ...(queueOriginals.has(sessionID) ? { promptedAt: Date.now() } : {}),
          })
          log(`handover (late) ${sessionID} -> ${targetString}`)
        } catch (error) {
          log(`switch ${sessionID} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    // 立即停止一个正在跑的会话（关闭接管时用）。只中断、不修改状态。
    async function stopSession(sessionID: string): Promise<void> {
      try {
        const info = await sessionInfo(sessionID)
        if (!busy(info)) return
        if (options.dryRun) {
          log(`dryRun: would interrupt ${sessionID}`)
          return
        }
        await ctx.session.interrupt({ sessionID } as never)
        log(`interrupted ${sessionID} (handover disabled)`)
      } catch (error) {
        log(`interrupt ${sessionID} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    async function drain(reason: string, opts: { interrupt?: boolean } = {}): Promise<void> {
      if (state.sessions.length === 0) {
        state.mode = "idle"
        return
      }
      state.mode = "draining"
      const entries = [...state.sessions]
      for (const entry of entries) {
        const info = await sessionInfo(entry.sessionID)
        const current = modelString(info?.model)
        const onTarget = current === targetString
        // 关闭接管时先停掉在跑的会话，否则它会继续在 DeepSeek 上把这一轮跑完。
        if (opts.interrupt && onTarget) await stopSession(entry.sessionID)
        if (!onTarget) {
          log(`drain ${entry.sessionID}: model is ${current ?? "unknown"}, left as is`)
          continue
        }
        if (!entry.originalModel) {
          log(`drain ${entry.sessionID}: original model unknown, left on ${targetString}`)
          continue
        }
        try {
          if (!options.dryRun) {
            await ctx.session.switchModel({
              sessionID: entry.sessionID,
              model: { providerID: entry.originalModel.providerID, id: entry.originalModel.id },
            } as never)
          }
          log(
            `drain ${entry.sessionID}: ${targetString} -> ${entry.originalModel.providerID}/${entry.originalModel.id} (${reason})`,
          )
        } catch (error) {
          log(`drain ${entry.sessionID} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      state.sessions = []
      state.enteredAt = undefined
      state.mode = "idle"
      state.reason = reason
    }

    async function driveQueue(): Promise<void> {
      if (state.mode !== "handover") return
      if (state.sessions.length === 0) return
      // 串行：只要还有会话在跑，就等它结束再发下一条
      for (const entry of state.sessions) {
        const info = await sessionInfo(entry.sessionID)
        if (busy(info)) return
      }
      const next = state.sessions.find((entry) => !entry.promptedAt)
      if (!next) return
      try {
        if (!options.dryRun) await ctx.session.prompt({ sessionID: next.sessionID, text: options.resumeText })
        next.promptedAt = Date.now()
        log(`resume prompt sent to ${next.sessionID} (${targetString})`)
      } catch (error) {
        next.promptedAt = Date.now()
        next.lastError = error instanceof Error ? error.message : String(error)
        log(`resume prompt to ${next.sessionID} failed: ${next.lastError}`)
      }
    }

    // ------------------------------------------------------------------
    // 余额 / 同伴插件
    // ------------------------------------------------------------------
    async function refreshBalance(): Promise<BalanceInfo> {
      const key = await resolveApiKey()
      if (!key) {
        return { ok: false, cny: null, currency: "CNY", available: false, at: Date.now(), error: "未找到 DeepSeek 凭据" }
      }
      const info = await fetchBalance(key, undefined, 15000)
      if (!info.ok) log(`balance query failed: ${info.error ?? "unknown"}`)
      return info
    }

    async function detectCompanion(): Promise<{ enabled: boolean; installed: boolean; note: string | null }> {
      const config = options.companion ?? {}
      if (config.enabled === false) return { enabled: false, installed: false, note: "未启用" }
      const wantedID = config.pluginID ?? "quota-watchdog"
      const wantedPath = config.package
      let installed = false
      try {
        const list = await ctx.plugin.list()
        installed = (list?.data ?? []).some((item) => {
          const id = String(item.id ?? "")
          if (id === wantedID || id.includes(wantedID)) return true
          const source = item.source as { type?: string; path?: string; target?: string } | undefined
          if (source?.type === "local" && wantedPath && source.path && samePath(source.path, wantedPath)) return true
          if (source?.type === "package" && wantedPath && source.target?.includes(wantedPath)) return true
          return false
        })
      } catch (error) {
        log(`plugin.list failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (installed) return { enabled: true, installed: true, note: null }

      if (config.autoInstall !== true) {
        return { enabled: false, installed: false, note: "未检测到 watchdog，且未开启自动安装" }
      }
      if (state.installAttemptedAt && Date.now() - state.installAttemptedAt < 10 * 60_000) {
        return { enabled: false, installed: false, note: "自动安装已尝试，等待 OpenCode 重启" }
      }
      state.installAttemptedAt = Date.now()
      const note = await tryInstall(wantedPath)
      return { enabled: false, installed: false, note }
    }

    async function tryInstall(packagePath?: string): Promise<string> {
      if (!packagePath) return "未配置 watchdog 的 package 路径，无法自动安装"
      if (!packagePath.includes("/")) return "只支持本地路径形式的 autoInstall，请手动安装包"
      try {
        await stat(join(packagePath, "package.json"))
      } catch {
        return `未找到 ${packagePath}/package.json，无法自动安装`
      }
      for (const candidate of CONFIG_CANDIDATES) {
        let text: string
        try {
          text = await readFile(candidate, "utf8")
        } catch {
          continue
        }
        if (text.includes(packagePath)) return `配置中已存在该插件，重启 OpenCode 后生效（${candidate}）`
        // OpenCode accepts both "plugin" and "plugins" as the array key.
        const index = text.search(/"plugins?"\s*:\s*\[/)
        if (index < 0) return `配置中没有 plugin 数组，无法自动写入（${candidate}）`
        const bracket = text.indexOf("[", index)
        if (bracket < 0) return `配置格式无法识别（${candidate}）`
        const entry = `\n    { "package": ${JSON.stringify(packagePath)}, "options": {} },`
        const next = text.slice(0, bracket + 1) + entry + text.slice(bracket + 1)
        try {
          await writeFile(`${candidate}.bak-deepseek-failover`, text, "utf8")
          await writeFile(candidate, next, "utf8")
          log(`autoInstall: added ${packagePath} to ${candidate}`)
          return `已写入 ${candidate}，重启 OpenCode 后生效`
        } catch (error) {
          return `写入配置失败：${error instanceof Error ? error.message : String(error)}`
        }
      }
      return "未找到 opencode 配置文件，无法自动安装"
    }

    // ------------------------------------------------------------------
    // 主循环
    // ------------------------------------------------------------------
    async function tick(): Promise<void> {
      if (retired) return
      if (!(await ensureOwner())) return

      const now = Date.now()

      const switchState = await readSwitch()
      if (
        switchState &&
        switchState.at > (state.switchAppliedAt ?? 0) &&
        (typeof switchState.handoverEnabled === "boolean" || typeof switchState.allowPeak === "boolean")
      ) {
        if (typeof switchState.handoverEnabled === "boolean") {
          if (state.handoverEnabled !== switchState.handoverEnabled) {
            log(`handover switch -> ${switchState.handoverEnabled ? "on" : "off"}`)
          }
          state.handoverEnabled = switchState.handoverEnabled
        }
        if (typeof switchState.allowPeak === "boolean") {
          if (state.allowPeak !== switchState.allowPeak) {
            log(`peak handover switch -> ${switchState.allowPeak ? "on" : "off"}`)
          }
          state.allowPeak = switchState.allowPeak
        }
        state.switchAppliedAt = switchState.at
      }
      if (typeof state.handoverEnabled !== "boolean") state.handoverEnabled = state.manualDisabled !== true
      if (typeof state.allowPeak !== "boolean") state.allowPeak = false

      const off = computeOffPeak(now, { peakWindows: options.peakWindows, holidayDates: options.holidayDates })
      state.lastOffPeak = off

      const view = await classifyWatchdog()
      state.lastWatchdog = {
        paused: view.paused,
        pauseCause: view.pauseCause,
        pausedWindow: view.pausedWindow,
        fresh: view.fresh,
        ageMs: view.ageMs,
      }

      if (!state.lastBalance || now - state.lastBalance.at > options.balancePollMs) {
        state.lastBalance = await refreshBalance()
      }

      // Today's spend comes from OpenCode's own cost ledger, so it survives a
      // restart and is accurate per model. A stale day boundary resets it.
      if (
        !state.lastUsage ||
        state.lastUsage.date !== localDateKey(now) ||
        now - state.lastUsage.at > options.usagePollMs
      ) {
        state.lastUsage = await readDeepSeekUsage(options.usageDbFile, {
          providerID: options.integrationID,
          now,
        })
      }

      const companion = await detectCompanion()
      state.companion = companion

      if (!options.enabled) {
        await drain("插件已禁用")
        state.mode = "disabled"
        state.reason = "已禁用"
      } else if (state.handoverEnabled === false) {
        await drain("已关闭接管", { interrupt: true })
        state.mode = "idle"
        state.reason = "已关闭接管，不干预会话（面板开关或 /deepseek-on 恢复）"
      } else if (!view.paused) {
        await drain(
          view.fresh ? "MiniMax 额度已恢复，交还 watchdog" : "watchdog 状态文件不可用，保持原状",
        )
        state.mode = "idle"
        state.reason = view.fresh ? "MiniMax 正常，无需接管" : "未收到 watchdog 状态（确认 watchdog 已安装并运行）"
      } else if (!off.offPeak && state.allowPeak !== true) {
        await drain(`DeepSeek 已进入${off.reason}，停止接管`)
        state.mode = "armed"
        state.reason = `MiniMax 额度不足，等待 DeepSeek 闲时（当前 ${off.reason}；可在面板开启峰时接管）`
      } else if (companion.enabled === false) {
        await drain("watchdog 未安装，无法确认接管状态")
        state.mode = "armed"
        state.reason = `MiniMax 额度不足，但未检测到 watchdog（${companion.note ?? "未安装"}）`
      } else {
        if (state.sessions.length === 0) await beginHandover(view)
        else await reconcile(view)
        if (state.mode === "handover") {
          state.reason = off.offPeak
            ? `DeepSeek 闲时接管中（${off.reason}）`
            : "DeepSeek 峰时接管中（已开启峰时接管）"
          await driveQueue()
        }
      }

      if (state.mode !== "handover" && state.sessions.length > 0) {
        await drain("退出接管")
      }

      const queueReady =
        view.paused &&
        (off.offPeak || state.allowPeak === true) &&
        state.handoverEnabled !== false &&
        companion.enabled !== false &&
        target !== undefined
      await publishHandover(state.reason, queueReady)
      await persist()
      if (rpcRegistration) {
        void rpcRegistration.events.emit("updated", await buildStatus()).catch((error) => {
          log(`emit status failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      }
    }

    // ------------------------------------------------------------------
    // 对外状态
    // ------------------------------------------------------------------
    async function buildStatus(source?: State): Promise<FailoverStatus> {
      // Always prefer the persisted state: the RPC handler may live on a
      // standby instance whose in-memory copy is stale.
      const view = source ?? (await readState()) ?? state
      const off = view.lastOffPeak ?? computeOffPeak(Date.now(), {
        peakWindows: options.peakWindows,
        holidayDates: options.holidayDates,
      })
      const sessions: FailoverSession[] = []
      for (const entry of view.sessions) {
        const info = await sessionInfo(entry.sessionID)
        sessions.push({
          sessionID: entry.sessionID,
          title: info?.title ?? entry.title ?? null,
          currentModel: modelString(info?.model),
          originalModel: entry.originalModel
            ? `${entry.originalModel.providerID}/${entry.originalModel.id}`
            : null,
          promptedAt: entry.promptedAt ?? null,
          busy: busy(info),
        })
      }
      const balance = view.lastBalance
      const persistedSwitch = await readSwitch()
      const handoverEnabled =
        typeof persistedSwitch?.handoverEnabled === "boolean"
          ? persistedSwitch.handoverEnabled
          : typeof view.handoverEnabled === "boolean"
            ? view.handoverEnabled
            : view.manualDisabled !== true
      const allowPeak =
        typeof persistedSwitch?.allowPeak === "boolean"
          ? persistedSwitch.allowPeak
          : typeof view.allowPeak === "boolean"
            ? view.allowPeak
            : false
      return {
        mode: view.mode,
        reason: view.reason,
        handoverEnabled,
        allowPeak,
        offPeak: off.offPeak,
        offPeakReason: off.reason,
        localTime: off.localTime,
        nextChangeAt: off.nextChangeAt,
        watchdog: {
          paused: view.lastWatchdog?.paused ?? false,
          pauseCause: view.lastWatchdog?.pauseCause ?? null,
          pausedWindow: view.lastWatchdog?.pausedWindow ?? null,
          fresh: view.lastWatchdog?.fresh ?? false,
          ageMs: view.lastWatchdog?.ageMs ?? null,
        },
        balance: {
          cny: balance?.cny ?? null,
          currency: balance?.currency ?? "CNY",
          warn: balance?.cny != null && balance.cny < options.balanceWarnCny,
          ok: balance?.ok ?? false,
          at: balance?.at ?? 0,
          error: balance?.error ?? null,
        },
        todayUsage: (() => {
          const usage = view.lastUsage
          if (!usage) return null
          return {
            date: usage.date,
            costUsd: usage.costUsd,
            costCny: usage.costUsd * options.usdToCny,
            messages: usage.messages,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            usdToCny: options.usdToCny,
            ok: usage.ok,
            at: usage.at,
            error: usage.error ?? null,
          }
        })(),
        sessions,
        companion: view.companion ?? { enabled: false, installed: false, note: null },
        targetModel: targetString,
        balanceWarnCny: options.balanceWarnCny,
        pollMs: options.pollMs,
        updatedAt: view.updatedAt,
        lastError: view.lastError ?? null,
      }
    }

    async function statusText(): Promise<string> {
      const status = await buildStatus()
      const lines: string[] = []
      lines.push(`DeepSeek 闲时接管：${status.mode} — ${status.reason}`)
      lines.push(`接管开关：${status.handoverEnabled ? "开" : "关（不干预会话）"}`)
      lines.push(`峰时接管：${status.allowPeak ? "开（非闲时也自动接管）" : "关（仅闲时接管）"}`)
      lines.push(`当前时间 ${status.localTime}，${status.offPeak ? "闲时（半价）" : "峰时"},下一次切换 ${formatWhen(status.nextChangeAt)}`)
      if (status.mode === "handover") {
        lines.push(`接管模型：${status.targetModel}，会话 ${status.sessions.length} 个`)
        for (const session of status.sessions) {
          lines.push(`  - ${session.sessionID.slice(0, 18)}… ${session.currentModel ?? "?"} ${session.busy ? "运行中" : "空闲"}`)
        }
      }
      lines.push(
        `DeepSeek 余额：${status.balance.cny === null ? "未知" : `¥${status.balance.cny.toFixed(2)}`}${
          status.balance.warn ? `（低于预警线 ¥${status.balanceWarnCny}）` : ""
        }`,
      )
      lines.push(
        `MiniMax：${status.watchdog.paused ? `已暂停（${status.watchdog.pauseCause ?? "?"}${status.watchdog.pausedWindow ? ` · ${status.watchdog.pausedWindow}` : ""}）` : "正常"}`,
      )
      lines.push(`watchdog 配合：${status.companion.enabled ? "已启用" : `未启用${status.companion.note ? `（${status.companion.note}）` : ""}`}`)
      return lines.join("\n")
    }

    async function registerRpc() {
      try {
        const registration = await ctx.rpc.register(DeepSeekRpc, {
          status: async () => buildStatus(),
          setEnabled: async (input) => {
            const enabled = Boolean((input as { enabled?: unknown }).enabled)
            await writeSwitch(enabled)
            log(`handover switch set to ${enabled ? "on" : "off"} via rpc`)
            return { enabled }
          },
          setAllowPeak: async (input) => {
            const enabled = Boolean((input as { enabled?: unknown }).enabled)
            await writeAllowPeak(enabled)
            log(`peak handover switch set to ${enabled ? "on" : "off"} via rpc`)
            return { enabled }
          },
        })
        return registration
      } catch (error) {
        log(`rpc register failed: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    }

    // ------------------------------------------------------------------
    // 启动
    // ------------------------------------------------------------------
    const stored = await readState()
    if (stored) {
      // 上一个实例可能是在接管中退出的：保留会话记录，本轮 tick 会按现状决定
      // 是继续接管还是把模型交还，不会把会话留在错误的模型上。
      state = { ...state, ...stored }
    }
    rpcRegistration = await registerRpc()

    try {
      ctx.command.transform((editor) => {
        editor.add({
          name: "deepseek-status",
          description: "deepseek-failover: show off-peak failover state",
          execute: async ({ sessionID }) => {
            const text = await statusText()
            log(`status requested\n${text}`)
            try {
              await ctx.session.synthetic({ sessionID, text })
            } catch (error) {
              log(`synthetic status failed: ${error instanceof Error ? error.message : String(error)}`)
            }
          },
        })
        editor.add({
          name: "deepseek-off",
          description: "deepseek-failover: stop taking over until /deepseek-on",
          execute: async ({ sessionID }) => {
            state.manualDisabled = true
            state.handoverEnabled = false
            state.switchAppliedAt = Date.now()
            await writeSwitch(false)
            await persist()
            log("manual disable requested")
            try {
              await ctx.session.synthetic({ sessionID, text: "已关闭 DeepSeek 闲时接管，执行 /deepseek-on 恢复。" })
            } catch {}
          },
        })
        editor.add({
          name: "deepseek-on",
          description: "deepseek-failover: allow off-peak takeover again",
          execute: async ({ sessionID }) => {
            state.manualDisabled = false
            state.handoverEnabled = true
            state.switchAppliedAt = Date.now()
            await writeSwitch(true)
            await persist()
            log("manual enable requested")
            try {
              await ctx.session.synthetic({ sessionID, text: "已恢复 DeepSeek 闲时接管。" })
            } catch {}
          },
        })
      })
    } catch (error) {
      log(`command registration failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    timer = setInterval(() => {
      void tick().catch((error) => log(`tick error: ${error instanceof Error ? error.message : String(error)}`))
    }, Math.max(1_000, options.pollMs))
    void tick().catch((error) => log(`first tick error: ${error instanceof Error ? error.message : String(error)}`))

    return async () => {
      retired = true
      if (timer) clearInterval(timer)
      try {
        await rpcRegistration?.dispose()
      } catch {}
      // Only the owner may hand the sessions back: a standby instance unloading
      // must not clear the handover the owner is relying on.
      if (state.owner !== instanceID) return
      try {
        await drain("插件已卸载")
        await publishHandover("unloaded")
        await persist()
      } catch (error) {
        log(`shutdown drain failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  },
})

// ---------------------------------------------------------------------------
// 纯函数工具
// ---------------------------------------------------------------------------
function parseModel(value: string): ModelRef | undefined {
  const index = value.indexOf("/")
  if (index <= 0 || index === value.length - 1) return undefined
  return { providerID: value.slice(0, index), id: value.slice(index + 1) }
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0))]
}

function samePath(a: string, b: string): boolean {
  const normalize = (value: string) => value.replace(/\/+$/, "")
  return normalize(a) === normalize(b) || normalize(a).endsWith(normalize(b)) || normalize(b).endsWith(normalize(a))
}

// 供测试使用的内部导出
export { parseModel as __parseModel, computeOffPeak, isPeakAt, nextTransitionAt, localParts }
