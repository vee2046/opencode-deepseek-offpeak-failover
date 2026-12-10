import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

/**
 * Today's DeepSeek spend, read from OpenCode's own message ledger.
 *
 * DeepSeek has no per-model usage API (the balance endpoint only returns a
 * total), so the accurate source is the `cost` OpenCode records on every
 * assistant message. That value is in USD because OpenCode prices models in
 * USD; the GUI converts it for display.
 */
export type DeepSeekUsage = {
  /** Local calendar day this bucket belongs to (YYYY-MM-DD). */
  date: string
  /** When the numbers were read. */
  at: number
  /** Spend recorded for the local day so far, in USD. */
  costUsd: number
  /** Assistant messages counted. */
  messages: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  /** False when the ledger could not be read (sqlite missing, locked, ...). */
  ok: boolean
  error?: string
}

export function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

export function localDateKey(now = Date.now()): string {
  const date = new Date(now)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function localDayStart(now = Date.now()): number {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function empty(now: number, error?: string): DeepSeekUsage {
  return {
    date: localDateKey(now),
    at: now,
    costUsd: 0,
    messages: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    ok: error === undefined,
    ...(error === undefined ? {} : { error }),
  }
}

/**
 * Sums today's assistant-message cost for one provider.
 *
 * Every value is read defensively: a missing sqlite binary, a locked database
 * or a schema change must never break the watchdog, so failures come back as
 * `ok: false` instead of throwing.
 */
export async function readDeepSeekUsage(
  dbFile: string,
  options: { providerID?: string; now?: number; sqliteBin?: string } = {},
): Promise<DeepSeekUsage> {
  const now = options.now ?? Date.now()
  const provider = options.providerID ?? "deepseek"
  if (!/^[A-Za-z0-9._-]+$/.test(provider)) return empty(now, `unsupported provider id: ${provider}`)

  const sql = [
    "select count(*) as messages,",
    "  coalesce(sum(json_extract(data,'$.cost')),0) as costUsd,",
    "  coalesce(sum(json_extract(data,'$.tokens.input')),0) as inputTokens,",
    "  coalesce(sum(json_extract(data,'$.tokens.output')),0) as outputTokens,",
    "  coalesce(sum(json_extract(data,'$.tokens.cache.read')),0) as cacheReadTokens",
    "from session_message",
    "where type = 'assistant'",
    `  and time_created >= ${localDayStart(now)}`,
    `  and json_extract(data,'$.model.providerID') = '${provider}'`,
  ].join("\n")

  try {
    const { stdout } = await run(options.sqliteBin ?? "sqlite3", ["-json", dbFile, sql], {
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    })
    const trimmed = stdout.trim()
    if (!trimmed) return empty(now)
    const rows = JSON.parse(trimmed) as Array<Record<string, number>>
    const row = rows[0] ?? {}
    return {
      date: localDateKey(now),
      at: now,
      costUsd: Number(row.costUsd ?? 0),
      messages: Number(row.messages ?? 0),
      inputTokens: Number(row.inputTokens ?? 0),
      outputTokens: Number(row.outputTokens ?? 0),
      cacheReadTokens: Number(row.cacheReadTokens ?? 0),
      ok: true,
    }
  } catch (error) {
    return empty(now, error instanceof Error ? error.message : String(error))
  }
}
