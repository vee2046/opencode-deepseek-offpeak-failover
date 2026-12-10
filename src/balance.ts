// DeepSeek 余额查询。
//
// GET https://api.deepseek.com/user/balance
// => { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "25.44", ... }] }

export type BalanceInfo = {
  ok: boolean
  /** 人民币余额；取不到时为 null */
  cny: number | null
  currency: string
  available: boolean
  at: number
  error?: string
}

export const EMPTY_BALANCE: BalanceInfo = {
  ok: false,
  cny: null,
  currency: "CNY",
  available: false,
  at: 0,
  error: "尚未查询",
}

type BalanceResponse = {
  is_available?: boolean
  balance_infos?: Array<{ currency?: string; total_balance?: string }>
}

export async function fetchBalance(
  apiKey: string,
  endpoint = "https://api.deepseek.com/user/balance",
  timeoutMs = 15000,
): Promise<BalanceInfo> {
  const at = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs))
  try {
    const response = await fetch(endpoint, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: controller.signal,
    })
    if (!response.ok) {
      return { ok: false, cny: null, currency: "CNY", available: false, at, error: `HTTP ${response.status}` }
    }
    const payload = (await response.json()) as BalanceResponse
    const infos = payload.balance_infos ?? []
    const cny = infos.find((item) => (item.currency ?? "").toUpperCase() === "CNY") ?? infos[0]
    const value = cny?.total_balance === undefined ? Number.NaN : Number.parseFloat(cny.total_balance)
    return {
      ok: true,
      cny: Number.isFinite(value) ? value : null,
      currency: (cny?.currency ?? "CNY").toUpperCase(),
      available: payload.is_available === true,
      at,
    }
  } catch (error) {
    return {
      ok: false,
      cny: null,
      currency: "CNY",
      available: false,
      at,
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    clearTimeout(timer)
  }
}
