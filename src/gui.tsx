/**
 * Desktop GUI part of the DeepSeek off-peak failover plugin.
 *
 * Adds:
 * - a composer pill showing the DeepSeek peak/off-peak state, the takeover
 *   state and the DeepSeek balance,
 * - a side panel tab with the full picture (handover sessions included),
 * - palette commands to open the panel.
 *
 * Every dynamic value is read inside the JSX so Solid's reactivity keeps the
 * panel live; nothing is captured in a plain variable at the top of a component.
 */
import { createSignal, onCleanup } from "solid-js"
import {
  Command,
  ComposerPill,
  MenuItem,
  Panel,
  Plugin,
  type ComposerPillRow,
  type ComposerPillTone,
  type PanelTab,
} from "@opencode/plugin/gui"
import { DeepSeekRpc, type FailoverStatus } from "./rpc"

function formatClock(epochMs: number | null): string {
  if (!epochMs) return "未知"
  return new Date(epochMs).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" })
}

function formatWhen(epochMs: number | null): string {
  if (!epochMs) return "未知"
  const date = new Date(epochMs)
  const time = date.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" })
  const today = new Date()
  if (date.toDateString() === today.toDateString()) return time
  return `${date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })} ${time}`
}

function balanceText(status: FailoverStatus): string {
  if (status.balance.cny === null) return status.balance.ok ? "未知" : "读取失败"
  return `¥${status.balance.cny.toFixed(2)}`
}

/** Today's spend, read from OpenCode's own cost ledger. */
function usageText(status: FailoverStatus): string | null {
  const usage = status.todayUsage
  if (!usage) return null
  if (!usage.ok) return "读取失败"
  const usd = usage.costUsd < 0.1 ? usage.costUsd.toFixed(4) : usage.costUsd.toFixed(2)
  return `$${usd} · ¥${usage.costCny.toFixed(2)}`
}

/** Short form of today's spend for the composer pill. */
function usageShort(status: FailoverStatus): string | null {
  const usage = status.todayUsage
  if (!usage || !usage.ok) return null
  const cny = typeof usage.costCny === "number" ? usage.costCny : usage.costUsd * (usage.usdToCny ?? 7.2)
  const amount = cny < 0.01 ? cny.toFixed(4) : cny.toFixed(2)
  return `¥${amount}`
}

function modeLabel(mode: FailoverStatus["mode"]): string {
  switch (mode) {
    case "handover":
      return "接管中"
    case "armed":
      return "等待条件"
    case "draining":
      return "交还中"
    case "disabled":
      return "已禁用"
    default:
      return "空闲"
  }
}

function modeColor(mode: FailoverStatus["mode"]): string {
  switch (mode) {
    case "handover":
      return "#22c55e"
    case "armed":
      return "#f59e0b"
    case "draining":
      return "#f59e0b"
    case "disabled":
      return "#9ca3af"
    default:
      return "#6b7280"
  }
}

export default Plugin.define({
  setup(ctx) {
    const [status, setStatus] = createSignal<FailoverStatus | null>(null)
    const client = ctx.client.rpc(DeepSeekRpc)

    async function refresh(): Promise<void> {
      try {
        setStatus((await client.status({})) as FailoverStatus)
      } catch {
        // RPC not registered yet or plugin disabled: keep the last data.
      }
    }

    // Runtime takeover switch. It is persisted by the server (storage key
    // "switch"), so it survives restarts and applies on dormant instances too.
    async function toggleAllowPeak(): Promise<void> {
      const current = status()
      if (!current) return
      try {
        await client.setAllowPeak({ enabled: !current.allowPeak })
      } catch {
        // Keep the old state; refresh below shows the truth.
      }
      await refresh()
    }

    async function toggleHandover(): Promise<void> {
      const current = status()
      if (!current) return
      try {
        await client.setEnabled({ enabled: !current.handoverEnabled })
      } catch {
        // Keep the old state; refresh below shows the truth.
      }
      await refresh()
    }

    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = client.events.on("updated", (event: { data?: unknown }) => {
        const payload = (event?.data ?? event) as FailoverStatus
        if (payload && typeof payload === "object" && "mode" in payload) setStatus(payload)
      })
    } catch {
      // Fall back to polling only.
    }

    const timer = setInterval(() => void refresh(), 20_000)
    void refresh()

    onCleanup(() => {
      clearInterval(timer)
      unsubscribe?.()
    })

    type PanelTarget = NonNullable<ReturnType<typeof ctx.sessions.current>>

    function openPanelFor(target?: PanelTarget): void {
      const session = target ?? ctx.sessions.current()
      if (session) ctx.layout.open(`${ctx.id}:deepseek`, session)
    }

    function openPanel(): void {
      openPanelFor()
    }

    const deepseekTab: PanelTab = { id: "deepseek", title: "DeepSeek 闲时" }

    ctx.add(Command, (): Command => ({
      id: "deepseek",
      title: "打开 DeepSeek 闲时接管面板",
      description: "deepseek-failover",
      run: openPanel,
    }))

    ctx.add(MenuItem, (): MenuItem => {
      const current = status()
      return {
        menu: "session.panel",
        id: "deepseek",
        title: "DeepSeek 闲时接管",
        description: !current
          ? "尚未获取状态"
          : current.mode === "handover"
            ? `接管中 · ${current.sessions.length} 个会话`
            : `${current.offPeak ? "闲时" : "峰时"} · ${balanceText(current)}`,
        run: openPanel,
      }
    })

    ctx.add(Panel, {
      id: "deepseek",
      region: "side",
      width: 460,
      list: (input) => (input.open.includes("deepseek") ? [deepseekTab] : []),
      render: () => (
        <div style={{ padding: "12px", "font-size": "13px", "line-height": 1.6, height: "100%", "overflow-y": "auto", "box-sizing": "border-box" }}>
          {/* ---------------------------------------------------------- 状态 */}
          <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center" }}>
            <strong>DeepSeek 闲时接管</strong>
            <span
              style={{
                "font-size": "11px",
                padding: "2px 8px",
                "border-radius": "999px",
                background: "rgba(127,127,127,.14)",
                color: status() ? modeColor(status()!.mode) : "#9ca3af",
              }}
            >
              {status() ? modeLabel(status()!.mode) : "加载中"}
            </span>
          </div>

          <div style={{ "margin-top": "8px", color: "#9ca3af", "font-size": "12px" }}>
            {status()?.reason ?? "正在读取状态…"}
          </div>

          {/* ---------------------------------------------------------- 开关 */}
          <div
            style={{
              "margin-top": "10px",
              display: "flex",
              "justify-content": "space-between",
              "align-items": "center",
              gap: "8px",
            }}
          >
            <span>接管开关</span>
            <button
              onClick={() => void toggleHandover()}
              style={{
                "font-size": "12px",
                padding: "3px 10px",
                "border-radius": "999px",
                border: "1px solid rgba(127,127,127,.3)",
                background: status()?.handoverEnabled ? "rgba(34,197,94,.16)" : "rgba(127,127,127,.14)",
                color: status()?.handoverEnabled ? "#22c55e" : "#9ca3af",
                cursor: "pointer",
              }}
            >
              {status() ? (status()!.handoverEnabled ? "已开启 · 点击关闭" : "已关闭 · 点击开启") : "—"}
            </button>
          </div>
          {status() && !status()!.handoverEnabled ? (
            <div style={{ color: "#9ca3af", "font-size": "12px", "margin-top": "4px" }}>
              已关闭：不切换、不驱动任何会话。已接管的会话会立即切回原模型。
            </div>
          ) : null}
          <div style={{ display: "flex", "align-items": "center", gap: "8px", "justify-content": "space-between", "margin-top": "10px" }}>
            <span>峰时接管</span>
            <button
              onClick={() => void toggleAllowPeak()}
              style={{
                "font-size": "12px",
                padding: "3px 10px",
                "border-radius": "999px",
                border: "1px solid rgba(127,127,127,.3)",
                background: status()?.allowPeak ? "rgba(245,158,11,.16)" : "rgba(127,127,127,.14)",
                color: status()?.allowPeak ? "#f59e0b" : "#9ca3af",
                cursor: "pointer",
              }}
            >
              {status() ? (status()!.allowPeak ? "已开启 · 点击关闭" : "仅闲时接管（默认）· 点击开启") : "—"}
            </button>
          </div>
          <div style={{ color: "#9ca3af", "font-size": "12px", "margin-top": "4px" }}>
            {status()?.allowPeak
              ? "已开启：非闲时（峰时原价）也会自动接管。"
              : "默认关闭：只在 DeepSeek 闲时（半价）自动接管。"}
          </div>

          {/* ---------------------------------------------------------- 时间 */}
          <div style={{ "margin-top": "12px", "border-top": "1px solid rgba(127,127,127,.18)", "padding-top": "10px" }}>
            <div style={{ display: "flex", "justify-content": "space-between" }}>
              <span>DeepSeek 计费</span>
              <span style={{ color: status()?.offPeak ? "#22c55e" : "#f59e0b", "font-weight": 600 }}>
                {status() ? (status()!.offPeak ? "闲时（半价）" : "峰时（原价）") : "—"}
              </span>
            </div>
            <div style={{ display: "flex", "justify-content": "space-between", color: "#9ca3af", "font-size": "12px" }}>
              <span>当前时间</span>
              <span>{status()?.localTime ?? "—"}</span>
            </div>
            <div style={{ display: "flex", "justify-content": "space-between", color: "#9ca3af", "font-size": "12px" }}>
              <span>下次切换</span>
              <span>
                {status() ? `${formatWhen(status()!.nextChangeAt)} → ${status()!.offPeak ? "峰时" : "闲时"}` : "—"}
              </span>
            </div>
          </div>

          {/* ---------------------------------------------------------- 余额 */}
          <div style={{ "margin-top": "12px", "border-top": "1px solid rgba(127,127,127,.18)", "padding-top": "10px" }}>
            <div style={{ display: "flex", "justify-content": "space-between" }}>
              <span>DeepSeek 余额</span>
              <span
                style={{
                  color: status()?.balance.warn ? "#f59e0b" : "#22c55e",
                  "font-weight": 600,
                }}
              >
                {status() ? balanceText(status()!) : "—"}
              </span>
            </div>
            {status()?.balance.warn ? (
              <div style={{ color: "#f59e0b", "font-size": "12px", "margin-top": "4px" }}>
                已低于预警线 {status()!.balanceWarnCny} 元；只是提醒，不影响接管。
              </div>
            ) : null}
            {status() && !status()!.balance.ok ? (
              <div style={{ color: "#ef4444", "font-size": "12px", "margin-top": "4px" }}>
                余额读取失败：{status()!.balance.error ?? "未知原因"}
              </div>
            ) : null}
            <div style={{ color: "#9ca3af", "font-size": "12px" }}>
              上次查询 {status()?.balance.at ? formatClock(status()!.balance.at) : "—"} · 每 10 分钟刷新
            </div>
          </div>

          {/* ------------------------------------------------------ 今日用量 */}
          <div style={{ "margin-top": "12px", "border-top": "1px solid rgba(127,127,127,.18)", "padding-top": "10px" }}>
            <div style={{ display: "flex", "justify-content": "space-between" }}>
              <span>今日 DeepSeek 用量</span>
              <span style={{ color: "#38bdf8", "font-weight": 600 }}>
                {status() ? usageText(status()!) ?? "—" : "—"}
              </span>
            </div>
            {status()?.todayUsage ? (
              <div style={{ color: "#9ca3af", "font-size": "12px", "margin-top": "4px" }}>
                {status()!.todayUsage!.messages} 次调用 · 输入 {status()!.todayUsage!.inputTokens} / 输出{" "}
                {status()!.todayUsage!.outputTokens} tokens
                {status()!.todayUsage!.cacheReadTokens
                  ? `（缓存命中 ${status()!.todayUsage!.cacheReadTokens}）`
                  : ""}
              </div>
            ) : null}
            {status()?.todayUsage && !status()!.todayUsage!.ok ? (
              <div style={{ color: "#ef4444", "font-size": "12px", "margin-top": "4px" }}>
                用量读取失败：{status()!.todayUsage!.error ?? "未知原因"}
              </div>
            ) : null}
            <div style={{ color: "#9ca3af", "font-size": "12px" }}>
              来自 OpenCode 成本记账 · 汇率 1 USD ≈ ¥{status()?.todayUsage?.usdToCny ?? "—"} · 每 2 分钟刷新
            </div>
          </div>

          {/* ---------------------------------------------------------- MiniMax */}
          <div style={{ "margin-top": "12px", "border-top": "1px solid rgba(127,127,127,.18)", "padding-top": "10px" }}>
            <div style={{ display: "flex", "justify-content": "space-between" }}>
              <span>MiniMax 状态</span>
              <span style={{ color: status()?.watchdog.paused ? "#ef4444" : "#22c55e", "font-weight": 600 }}>
                {status() ? (status()!.watchdog.paused ? "额度不足（已暂停）" : "正常") : "—"}
              </span>
            </div>
            {status()?.watchdog.pauseCause ? (
              <div style={{ color: "#9ca3af", "font-size": "12px" }}>
                原因 {status()!.watchdog.pauseCause}
                {status()!.watchdog.pausedWindow ? ` · ${status()!.watchdog.pausedWindow} 窗口` : ""}
              </div>
            ) : null}
            {status() && !status()!.watchdog.fresh ? (
              <div style={{ color: "#f59e0b", "font-size": "12px", "margin-top": "4px" }}>
                未收到 watchdog 的最新状态（{status()!.companion.installed ? "可能已停止心跳" : "watchdog 未安装"}）
              </div>
            ) : null}
          </div>

          {/* ---------------------------------------------------------- 接管会话 */}
          <div style={{ "margin-top": "12px", "border-top": "1px solid rgba(127,127,127,.18)", "padding-top": "10px" }}>
            <div style={{ display: "flex", "justify-content": "space-between" }}>
              <span>接管会话</span>
              <span style={{ color: "#9ca3af", "font-size": "12px" }}>
                {status()?.sessions.length ?? 0} 个 · {status()?.targetModel ?? "—"}
              </span>
            </div>
            {(status()?.sessions.length ?? 0) === 0 ? (
              <div style={{ color: "#9ca3af", "font-size": "12px", "margin-top": "4px" }}>当前没有接管中的会话。</div>
            ) : (
              <div style={{ "margin-top": "6px", display: "grid", gap: "6px" }}>
                {status()!.sessions.map((session) => (
                  <div
                    style={{
                      padding: "6px 8px",
                      "border-radius": "8px",
                      background: "rgba(127,127,127,.1)",
                      "font-size": "12px",
                    }}
                  >
                    <div style={{ display: "flex", "justify-content": "space-between", gap: "8px" }}>
                      <span style={{ overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>
                        {session.title ?? session.sessionID.slice(0, 16)}
                      </span>
                      <span style={{ color: session.busy ? "#22c55e" : "#9ca3af", "flex-shrink": 0 }}>
                        {session.busy ? "运行中" : "空闲"}
                      </span>
                    </div>
                    <div style={{ color: "#9ca3af" }}>
                      {session.currentModel ?? "?"}
                      {session.originalModel ? ` ← ${session.originalModel}` : ""}
                      {session.promptedAt ? ` · ${formatClock(session.promptedAt)} 已续跑` : " · 待续跑"}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* ---------------------------------------------------------- 配合 */}
          <div style={{ "margin-top": "12px", "border-top": "1px solid rgba(127,127,127,.18)", "padding-top": "10px" }}>
            <div style={{ display: "flex", "justify-content": "space-between" }}>
              <span>与 watchdog 配合</span>
              <span style={{ color: status()?.companion.enabled ? "#22c55e" : "#f59e0b", "font-weight": 600 }}>
                {status() ? (status()!.companion.enabled ? "已启用" : "未启用") : "—"}
              </span>
            </div>
            {status()?.companion.note ? (
              <div style={{ color: "#9ca3af", "font-size": "12px" }}>{status()!.companion.note}</div>
            ) : null}
          </div>
        </div>
      ),
    })

    ctx.add(ComposerPill, {
      id: "deepseek",
      order: 1,
      show: (input) => {
        const current = status()
        if (!current || current.mode === "disabled") return undefined
        const handover = current.mode === "handover"
        const warn = current.balance.warn
        const peak = !current.offPeak
        // DeepSeek peak hours cost double, so working then always carries a
        // warning mark on the pill.
        const tone: ComposerPillTone = peak || warn ? "warning" : "success"
        const spend = usageShort(current)
        const spendSuffix = spend ? ` · 今日 ${spend}` : ""
        const rows: ComposerPillRow[] = []

        rows.push({
          id: "offpeak",
          label: current.offPeak ? "🌙 DeepSeek 闲时（半价）" : "☀ DeepSeek 峰时（原价）",
          detail: `${formatWhen(current.nextChangeAt)} 切换`,
          tone: current.offPeak ? "success" : "warning",
        })
        rows.push({
          id: "switch",
          label: current.handoverEnabled ? "接管：开" : "接管：关（不干预会话）",
          detail: current.handoverEnabled ? "点击关闭接管" : "点击开启接管",
          tone: current.handoverEnabled ? "success" : "warning",
          run: () => void toggleHandover(),
        })
        rows.push({
          id: "peak",
          label: current.allowPeak ? "峰时接管：开" : "峰时接管：关（仅闲时）",
          detail: current.allowPeak ? "点击关闭（恢复仅闲时接管）" : "点击开启（非闲时也接管）",
          tone: current.allowPeak ? "warning" : "success",
          run: () => void toggleAllowPeak(),
        })
        rows.push({
          id: "balance",
          label: `DeepSeek 余额 ${balanceText(current)}`,
          detail: warn ? `低于预警线 ${current.balanceWarnCny} 元` : "点击查看详情",
          tone: warn ? "warning" : "success",
        })
        const usage = usageText(current)
        if (usage) {
          rows.push({
            id: "usage",
            label: `今日用量 ${usage}`,
            detail: `${current.todayUsage?.messages ?? 0} 次调用`,
            tone: "success",
          })
        }
        if (current.watchdog.paused) {
          rows.push({
            id: "minimax",
            label: "MiniMax 额度不足（已暂停）",
            detail: current.watchdog.pausedWindow ? `${current.watchdog.pausedWindow} 窗口` : undefined,
            tone: "danger",
          })
        }
        if (handover) {
          for (const session of current.sessions) {
            rows.push({
              id: `session-${session.sessionID}`,
              label: `${session.busy ? "运行中" : "空闲"} · ${session.title ?? session.sessionID.slice(0, 14)}`,
              detail: session.originalModel ? `原模型 ${session.originalModel}` : undefined,
              tone: "success",
            })
          }
        } else if (current.mode === "armed") {
          rows.push({
            id: "armed",
            label: "等待接管条件",
            detail: current.reason,
            tone: "warning",
          })
        }
        rows.push({
          id: "open",
          label: "打开 DeepSeek 闲时面板",
          icon: "sidebar",
          run: () => openPanelFor(input.session),
        })

        const label = !current.handoverEnabled
          ? `🌙 接管已关${spendSuffix}`
          : handover
            ? `${peak ? "⚠ " : ""}⇄ 接管中 ${current.sessions.length}${spendSuffix}`
            : `${peak ? "⚠ " : "🌙 "}${peak ? "峰时" : "闲时"} ${balanceText(current)}${spendSuffix}`
        const title = !current.handoverEnabled
          ? "已关闭接管：不切换、不驱动任何会话。点击可重新开启。"
          : handover
          ? `MiniMax 额度不足，${current.sessions.length} 个会话已切到 ${current.targetModel} 继续执行（DeepSeek ${current.offPeak ? "闲时半价" : "峰时原价，已开启峰时接管"}）。${
              current.offPeak ? "闲时结束或 MiniMax 恢复时自动交还。" : ""
            }`
          : current.watchdog.paused && !current.offPeak
            ? `MiniMax 额度不足，但当前是 DeepSeek 峰时（原价），因此没有接管。下一次闲时 ${formatWhen(current.nextChangeAt)} 开始；也可在面板/胶囊开启「峰时接管」。`
            : `DeepSeek ${current.offPeak ? "闲时半价" : "峰时原价"}，余额 ${balanceText(current)}${spend ? `，今日已用 ${spend}` : ""}。点击查看详情`

        return {
          label,
          tone,
          title,
          rows,
          run: () => openPanelFor(input.session),
        }
      },
    })
  },
})
