/**
 * RPC contract of the DeepSeek off-peak failover plugin.
 *
 * The server part registers `status` and emits `updated` on every state
 * change; the desktop GUI renders the composer pill and the sidebar panel
 * from this payload.
 */
import { Rpc } from "@opencode/plugin/rpc"

const emptyInput = { type: "object", properties: {}, additionalProperties: false } as const

const statusSchema = {
  type: "object",
  properties: {
    mode: { type: "string", enum: ["disabled", "idle", "armed", "handover", "draining"] },
    reason: { type: "string" },
    handoverEnabled: { type: "boolean" },
    allowPeak: { type: "boolean" },
    offPeak: { type: "boolean" },
    offPeakReason: { type: "string" },
    localTime: { type: "string" },
    nextChangeAt: { type: ["number", "null"] },
    watchdog: {
      type: "object",
      properties: {
        paused: { type: "boolean" },
        pauseCause: { type: ["string", "null"] },
        pausedWindow: { type: ["string", "null"] },
        fresh: { type: "boolean" },
        ageMs: { type: ["number", "null"] },
      },
      required: ["paused", "pauseCause", "pausedWindow", "fresh", "ageMs"],
      additionalProperties: false,
    },
    balance: {
      type: "object",
      properties: {
        cny: { type: ["number", "null"] },
        currency: { type: "string" },
        warn: { type: "boolean" },
        ok: { type: "boolean" },
        at: { type: "number" },
        error: { type: ["string", "null"] },
      },
      required: ["cny", "currency", "warn", "ok", "at", "error"],
      additionalProperties: false,
    },
    todayUsage: {
      type: ["object", "null"],
      properties: {
        date: { type: "string" },
        costUsd: { type: "number" },
        costCny: { type: "number" },
        messages: { type: "number" },
        inputTokens: { type: "number" },
        outputTokens: { type: "number" },
        cacheReadTokens: { type: "number" },
        usdToCny: { type: "number" },
        ok: { type: "boolean" },
        at: { type: "number" },
        error: { type: ["string", "null"] },
      },
      required: [
        "date",
        "costUsd",
        "costCny",
        "messages",
        "inputTokens",
        "outputTokens",
        "cacheReadTokens",
        "usdToCny",
        "ok",
        "at",
        "error",
      ],
      additionalProperties: false,
    },
    sessions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          title: { type: ["string", "null"] },
          currentModel: { type: ["string", "null"] },
          originalModel: { type: ["string", "null"] },
          promptedAt: { type: ["number", "null"] },
          busy: { type: "boolean" },
        },
        required: ["sessionID", "title", "currentModel", "originalModel", "promptedAt", "busy"],
        additionalProperties: false,
      },
    },
    companion: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        installed: { type: "boolean" },
        note: { type: ["string", "null"] },
      },
      required: ["enabled", "installed", "note"],
      additionalProperties: false,
    },
    targetModel: { type: "string" },
    balanceWarnCny: { type: "number" },
    pollMs: { type: "number" },
    updatedAt: { type: "number" },
    lastError: { type: ["string", "null"] },
  },
  required: [
    "mode",
    "reason",
    "handoverEnabled",
    "allowPeak",
    "offPeak",
    "offPeakReason",
    "localTime",
    "nextChangeAt",
    "watchdog",
    "balance",
    "todayUsage",
    "sessions",
    "companion",
    "targetModel",
    "balanceWarnCny",
    "pollMs",
    "updatedAt",
    "lastError",
  ],
  additionalProperties: false,
} as const

const switchInput = {
  type: "object",
  properties: { enabled: { type: "boolean" } },
  required: ["enabled"],
  additionalProperties: false,
} as const

const switchOutput = {
  type: "object",
  properties: { enabled: { type: "boolean" } },
  required: ["enabled"],
  additionalProperties: false,
} as const

export const DeepSeekRpc = Rpc.define({
  id: "deepseek-failover",
  methods: {
    status: { input: emptyInput, output: statusSchema },
    setEnabled: { input: switchInput, output: switchOutput },
    setAllowPeak: { input: switchInput, output: switchOutput },
  },
  events: {
    updated: { schema: statusSchema },
  },
})

export type FailoverSession = {
  sessionID: string
  title: string | null
  currentModel: string | null
  originalModel: string | null
  promptedAt: number | null
  busy: boolean
}

export type FailoverStatus = {
  mode: "disabled" | "idle" | "armed" | "handover" | "draining"
  reason: string
  /** Runtime takeover switch. When false the plugin leaves every session alone. */
  handoverEnabled: boolean
  /** Allow taking over during DeepSeek peak hours too. Off by default. */
  allowPeak: boolean
  offPeak: boolean
  offPeakReason: string
  localTime: string
  nextChangeAt: number | null
  watchdog: {
    paused: boolean
    pauseCause: string | null
    pausedWindow: string | null
    fresh: boolean
    ageMs: number | null
  }
  balance: {
    cny: number | null
    currency: string
    warn: boolean
    ok: boolean
    at: number
    error: string | null
  }
  /** Today's DeepSeek spend recorded by OpenCode (USD) plus a CNY estimate. */
  todayUsage: {
    date: string
    costUsd: number
    costCny: number
    messages: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    usdToCny: number
    ok: boolean
    at: number
    error: string | null
  } | null
  sessions: FailoverSession[]
  companion: { enabled: boolean; installed: boolean; note: string | null }
  targetModel: string
  balanceWarnCny: number
  pollMs: number
  updatedAt: number
  lastError: string | null
}
