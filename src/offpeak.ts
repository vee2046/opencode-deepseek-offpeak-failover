// DeepSeek 闲时判定。
//
// 官方口径（2026 版价目表）：峰时 = 周一至周五，UTC 01:00–04:00 与 06:00–10:00，
// 即北京时间 09:00–12:00、14:00–18:00，并且**排除中国法定节假日**。其余全部时间
// 都是闲时（工作日其余时段、整个周末、整个法定节假日），闲时单价为峰时的一半。
//
// 节假日无法从接口获取，只能内置/配置。默认留空，即"节假日按普通工作日处理"：
// 这种失败方向是"本该接管却没接管"（少花钱），而不是"峰时误判成闲时"（多花钱）。

export type PeakWindow = { from: string; to: string }

export type OffPeakOptions = {
  /** 峰时段（本地时间 HH:MM），默认 09:00–12:00、14:00–18:00 */
  peakWindows?: PeakWindow[]
  /** 中国法定节假日（YYYY-MM-DD），全天按闲时处理 */
  holidayDates?: string[]
  /** 相对 UTC 的分钟偏移，默认 +480（UTC+8，无夏令时） */
  timezoneOffsetMinutes?: number
}

export type OffPeakInfo = {
  offPeak: boolean
  /** 人类可读的原因，如"周末""法定节假日""工作日闲时""峰时 09:00–12:00" */
  reason: string
  /** 下一次峰/闲切换的时间戳；找不到时返回 null */
  nextChangeAt: number | null
  /** 本地时间 HH:MM */
  localTime: string
  /** 本地日期 YYYY-MM-DD */
  localDate: string
}

const DEFAULT_PEAK_WINDOWS: PeakWindow[] = [
  { from: "09:00", to: "12:00" },
  { from: "14:00", to: "18:00" },
]

const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000

/** "09:30" -> 570（允许 "9:30"） */
export function parseClock(value: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!match) return Number.NaN
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return Number.NaN
  return hours * 60 + minutes
}

function offsetMinutes(options: OffPeakOptions): number {
  const configured = options.timezoneOffsetMinutes
  return typeof configured === "number" && Number.isFinite(configured) ? configured : 480
}

/** 把任意时间戳换算成目标时区的"墙上时间"片段（用 UTC 字段承载，避免依赖本机时区）。 */
export function localParts(ms: number, options: OffPeakOptions = {}) {
  const shifted = new Date(ms + offsetMinutes(options) * MINUTE_MS)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0")
  const day = String(shifted.getUTCDate()).padStart(2, "0")
  return {
    weekday: shifted.getUTCDay(), // 0 = 周日
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
    date: `${year}-${month}-${day}`,
    time: `${String(shifted.getUTCHours()).padStart(2, "0")}:${String(shifted.getUTCMinutes()).padStart(2, "0")}`,
  }
}

function windows(options: OffPeakOptions): Array<{ from: number; to: number }> {
  const configured = options.peakWindows?.length ? options.peakWindows : DEFAULT_PEAK_WINDOWS
  const parsed: Array<{ from: number; to: number }> = []
  for (const window of configured) {
    const from = parseClock(window.from)
    const to = parseClock(window.to)
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) parsed.push({ from, to })
  }
  return parsed.length > 0 ? parsed : DEFAULT_PEAK_WINDOWS.map((w) => ({ from: parseClock(w.from), to: parseClock(w.to) }))
}

export function isHoliday(date: string, options: OffPeakOptions): boolean {
  return (options.holidayDates ?? []).includes(date)
}

/** 某个时间点是否处于峰时（不含"下一次切换时间"的计算）。 */
export function isPeakAt(ms: number, options: OffPeakOptions = {}): boolean {
  const parts = localParts(ms, options)
  if (parts.weekday === 0 || parts.weekday === 6) return false
  if (isHoliday(parts.date, options)) return false
  return windows(options).some((window) => parts.minutes >= window.from && parts.minutes < window.to)
}

/**
 * 计算下一次峰/闲切换的时间。做法是把未来 15 天里所有可能的边界
 * （本地 00:00、各峰时段的起点与终点）排好序，取第一个"峰闲状态与现在不同"的时刻。
 */
export function nextTransitionAt(ms: number, options: OffPeakOptions = {}): number | null {
  const current = isPeakAt(ms, options)
  const offset = offsetMinutes(options) * MINUTE_MS
  const base = localParts(ms, options)
  const boundaries = new Set<number>([0, 9 * 60, 12 * 60, 14 * 60, 18 * 60])
  for (const window of windows(options)) {
    boundaries.add(window.from)
    boundaries.add(window.to)
  }
  // 以本地当天 00:00 为锚点，逐天枚举边界
  const anchor = ms - (base.minutes * MINUTE_MS) - offset
  const candidates: number[] = []
  for (let day = 0; day <= 15; day += 1) {
    for (const minute of boundaries) {
      const at = anchor + day * DAY_MS + minute * MINUTE_MS + offset
      if (at > ms) candidates.push(at)
    }
  }
  candidates.sort((a, b) => a - b)
  for (const at of candidates) {
    if (isPeakAt(at, options) !== current) return at
  }
  return null
}

export function computeOffPeak(ms: number, options: OffPeakOptions = {}): OffPeakInfo {
  const parts = localParts(ms, options)
  const peak = isPeakAt(ms, options)
  let reason: string
  if (parts.weekday === 0 || parts.weekday === 6) reason = "周末"
  else if (isHoliday(parts.date, options)) reason = "法定节假日"
  else if (peak) {
    const window = windows(options).find((item) => parts.minutes >= item.from && parts.minutes < item.to)
    reason = window ? `峰时 ${clock(window.from)}–${clock(window.to)}` : "峰时"
  } else reason = "工作日闲时"
  return {
    offPeak: !peak,
    reason,
    nextChangeAt: nextTransitionAt(ms, options),
    localTime: parts.time,
    localDate: parts.date,
  }
}

export function clock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`
}

export function formatWhen(ms: number | null | undefined): string {
  if (!ms) return "未知"
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
