import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

// Desktop counterpart of the TUI meter: publish the Go windows to the model
// picker's native usage meter (Models.SetGoUsage) and mirror them, with the
// session's context usage, in a "Go usage" side panel. The auth key is read
// from ~/.local/share/opencode/auth.json via a supervised process (the GUI
// sandbox has no fs access to the home dir) and never logged. The TUI's
// richer rows (cache, forecast) stay TUI-only for now.
type Win = "rolling" | "weekly" | "monthly"
type UsageWindow = { percent: number; resetsAt: string; status: string }
type Usage = Partial<Record<Win, UsageWindow>>

const USAGE_URL = "https://opencode.ai/zen/go/v1/usage"
const WINDOW_KEYS: Win[] = ["rolling", "weekly", "monthly"]
const WINDOW_LABELS: Record<Win, string> = { rolling: "5h", weekly: "Weekly", monthly: "Monthly" }
const REFRESH_MS = 30_000

function isUsageWindow(value: unknown): value is UsageWindow {
  const window = value as UsageWindow | null | undefined
  return (
    !!window &&
    typeof window.percent === "number" &&
    typeof window.resetsAt === "string" &&
    !Number.isNaN(Date.parse(window.resetsAt))
  )
}

// Total for `unknown`, mirroring src/usage.ts parseUsage: an unrecognised
// payload becomes null and the meter clears instead of crashing the half.
function parseUsage(raw: unknown): Usage | null {
  const sent = (raw as { usage?: Record<string, unknown> } | null | undefined)?.usage
  if (!sent || typeof sent !== "object") return null
  const usage: Usage = {}
  for (const key of WINDOW_KEYS) {
    const window = sent[key]
    if (isUsageWindow(window)) {
      usage[key] = {
        percent: window.percent,
        resetsAt: window.resetsAt,
        status: typeof window.status === "string" ? window.status : "",
      }
    }
  }
  return Object.keys(usage).length > 0 ? usage : null
}

// Forecast math mirrored from src/windows.ts projected(): where this window
// lands at its reset if usage keeps the average pace since it opened.
const WINDOW_SECONDS: Record<string, number> = { rolling: 5 * 3600, weekly: 7 * 86400 }
function minusMonth(dt: Date): Date {
  const month = (dt.getUTCMonth() + 11) % 12
  const year = dt.getUTCMonth() === 0 ? dt.getUTCFullYear() - 1 : dt.getUTCFullYear()
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const shifted = new Date(dt.getTime())
  shifted.setUTCFullYear(year, month, Math.min(dt.getUTCDate(), lastDay))
  return shifted
}
function windowStart(win: Win, resetsAt: string): Date {
  const reset = new Date(resetsAt)
  if (win === "monthly") return minusMonth(reset)
  return new Date(reset.getTime() - WINDOW_SECONDS[win] * 1000)
}
function projected(win: Win, resetsAt: string, percent: number, minElapsedPct = 5): number | null {
  const now = new Date()
  const start = windowStart(win, resetsAt)
  const elapsed = (now.getTime() - start.getTime()) / 1000
  const total = (new Date(resetsAt).getTime() - start.getTime()) / 1000
  if (elapsed < (total * minElapsedPct) / 100) return null
  return Math.round((percent * total) / elapsed)
}

// Detail line helpers, mirroring src/windows.ts remaining/humanize.
function elapsedPct(win: Win, resetsAt: string): number {
  const now = new Date()
  const start = windowStart(win, resetsAt)
  const total = (new Date(resetsAt).getTime() - start.getTime()) / 1000
  return total > 0 ? Math.max(0, Math.min(100, ((now.getTime() - start.getTime()) / 1000 / total) * 100)) : 0
}
function countdown(resetsAt: string): string {
  const secs = Math.max(0, Math.trunc((new Date(resetsAt).getTime() - Date.now()) / 1000))
  const days = Math.trunc(secs / 86400)
  const hours = Math.trunc((secs % 86400) / 3600)
  const mins = Math.trunc((secs % 3600) / 60)
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`
  if (hours) return mins ? `${hours}h ${mins}m` : `${hours}h`
  return `${mins}m`
}

type CacheTokens = { input?: number; cache?: { read?: number; write?: number } }
function cacheRate(tokens: CacheTokens | undefined): number | undefined {
  if (!tokens) return undefined
  const read = tokens.cache?.read ?? 0
  const total = (tokens.input ?? 0) + read + (tokens.cache?.write ?? 0)
  return total > 0 ? (read / total) * 100 : undefined
}

export default plugin.defineWindow((ctx) => {
  const Models = ctx.GetService("Models")
  const Http = ctx.GetService("Http")
  const Process = ctx.GetService("Process")
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Layout = ctx.GetService("Layout")
  const changed = ctx.CreateSignal()

  let lastFetch = 0
  let fetching = false
  let usage: Usage | null = null
  const lastWindowState: Record<string, { percent: number; resetsAt: string }> = {}
  let contextPct: number | undefined
  let cacheHitPct: number | undefined
  let cacheTrendVal: number | undefined
  let lastCacheFetch = 0
  let cacheFetching = false

  function updateContext() {
    const routed = Sessions.Routed()
    if (routed?.usage && routed.providerId && routed.modelId) {
      const info = Models.Get(routed.providerId, routed.modelId)
      if (info?.contextLimit) {
        const used =
          routed.usage.input + routed.usage.output + routed.usage.reasoning +
          routed.usage.cacheRead + routed.usage.cacheWrite
        contextPct = (used / info.contextLimit) * 100
      }
    }
  }

  async function loadCache() {
    if (cacheFetching || Date.now() - lastCacheFetch < REFRESH_MS) return
    const routed = Sessions.Routed()
    if (!routed?.id) return
    cacheFetching = true
    try {
      const res = (await Server.RequestAsync("GET", `/api/session/${routed.id}/message?limit=20&order=desc`)) as any
      lastCacheFetch = Date.now()
      const raw = res?.json
      const messages = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : []
      const rates: number[] = []
      for (const message of messages) {
        if ((message.type ?? message.role) !== "assistant") continue
        const value = cacheRate(message.tokens)
        if (value !== undefined) rates.push(value)
        if (rates.length === 2) break
      }
      cacheHitPct = rates[0]
      cacheTrendVal = rates.length > 1 ? rates[0] - rates[1] : undefined
      changed.Fire()
    } catch {
      // No cache row until a later refresh manages it.
    } finally {
      cacheFetching = false
    }
  }

  function notifyWindows(next: Usage) {
    const Toast = ctx.GetService("Toast")
    for (const keyName of WINDOW_KEYS) {
      const window = next[keyName]
      if (!window) continue
      const prev = lastWindowState[keyName]
      const label = WINDOW_LABELS[keyName]
      if (prev && prev.resetsAt !== window.resetsAt) {
        Toast.Success(`${label} window reset`, `Resets again in ${countdown(window.resetsAt)}`)
      } else if (prev && prev.resetsAt === window.resetsAt) {
        if (prev.percent < 90 && window.percent >= 90)
          Toast.Error(`${label} at ${Math.round(window.percent)}%`, `Resets in ${countdown(window.resetsAt)}`)
        else if (prev.percent < 70 && window.percent >= 70)
          Toast.Info(`${label} at ${Math.round(window.percent)}%`, `Resets in ${countdown(window.resetsAt)}`)
      }
      lastWindowState[keyName] = { percent: window.percent, resetsAt: window.resetsAt }
    }
  }

  async function refresh() {
    updateContext()
    void loadCache()
    if (fetching || Date.now() - lastFetch < REFRESH_MS) {
      changed.Fire()
      return
    }
    fetching = true
    try {
      const cat = await Process.RunAsync({
        program: "sh",
        args: ["-c", "cat ~/.local/share/opencode/auth.json 2>/dev/null"],
        timeout: 10,
      })
      const key = (JSON.parse(cat.stdout || "{}") as Record<string, { key?: unknown }>)?.["opencode-go"]?.key
      if (typeof key !== "string" || !key.length) {
        Models.SetGoUsage(undefined)
        usage = null
        changed.Fire()
        return
      }
      const res = await Http.FetchAsync({
        url: USAGE_URL,
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
          "User-Agent": "opencode/2.0.26",
        },
        timeout: 20,
      })
      lastFetch = Date.now()
      if (!res.ok) return
      usage = parseUsage(res.json)
      if (!usage) {
        Models.SetGoUsage(undefined)
        changed.Fire()
        return
      }
      const go: Record<string, { percent: number; limited: boolean; resetsAt: number }> = {}
      for (const keyName of WINDOW_KEYS) {
        const window = usage[keyName]
        if (!window) continue
        go[keyName] = {
          percent: window.percent,
          limited: window.percent >= 100 || window.status.toLowerCase().includes("limit"),
          resetsAt: Date.parse(window.resetsAt),
        }
      }
      notifyWindows(usage)
      Models.SetGoUsage(go as any)
      changed.Fire()
    } catch {
      // Keep the previous meter on transient failures.
    } finally {
      fetching = false
    }
  }

  // The note sits under the bar, full width: on the header row a long note
  // (resets/elapsed/pace, or the cache trend) was clipped at the panel edge.
  // goodWhenHigh inverts the tone scale for the cache row, where high is good.
  const bar = (label: string, percent: number, note?: string, alert = false, decimals = 0, goodWhenHigh = false) => {
    const tone = goodWhenHigh
      ? percent >= 90
        ? "success"
        : percent >= 70
          ? "accent"
          : "warning"
      : alert || percent >= 90
        ? "danger"
        : percent >= 70
          ? "warning"
          : "accent"
    const ink = goodWhenHigh
      ? percent >= 90
        ? "status-success"
        : percent >= 70
          ? "text-weak"
          : "status-warning"
      : alert || percent >= 90
        ? "status-danger"
        : percent >= 70
          ? "status-warning"
          : "text-weak"
    return ui.col({ gap: 4 }, [
      ui.row({ gap: 8 }, [
        ui.text(label, { weight: "semibold" }),
        ui.text(decimals ? `${(Math.floor(percent * 10) / 10).toFixed(1)}%` : `${Math.round(percent)}%`, {
          color: ink,
        }),
      ]),
      ui.progressBar({
        value: Math.max(0, Math.min(100, percent)),
        tone,
        height: 8,
      }),
      ...(note ? [ui.text(note, { color: "text-weak", wrap: true })] : []),
    ])
  }

  ctx.AddPanel({
    id: "usage",
    title: "Go usage",
    description: "Session context and OpenCode Go plan windows",
    onFocus: () => {
      void refresh()
    },
    render: (view: any, props: { sessionId: string }) =>
      view.Memo("go-usage-panel", `${props.sessionId}:${changed.Version()}`, () =>
        ui.col({ gap: 14, pad: 12 }, [
          ui.text("Go usage", { weight: "semibold" }),
          ...(contextPct !== undefined ? [bar("Context", contextPct)] : []),
          ...(cacheHitPct !== undefined
            ? [
                bar(
                  "Cache hit",
                  cacheHitPct,
                  cacheTrendVal === undefined || Math.abs(cacheTrendVal) < 0.05
                    ? undefined
                    : `${cacheTrendVal > 0 ? "↑" : "↓"}${Math.abs(cacheTrendVal).toFixed(1)}%`,
                  false,
                  1,
                  true,
                ),
              ]
            : []),
          ...(usage
            ? WINDOW_KEYS.filter((keyName) => usage?.[keyName]).map((keyName) => {
                const window = usage![keyName]!
                const pace = projected(keyName, window.resetsAt, window.percent)
                return bar(
                  WINDOW_LABELS[keyName],
                  window.percent,
                  `resets in ${countdown(window.resetsAt)} · ${Math.round(elapsedPct(keyName, window.resetsAt))}% elapsed${pace !== null && pace > window.percent ? ` · reaches ${pace}% pace` : ""}`,
                  pace !== null && pace > 100,
                )
              })
            : [ui.text("No usage data", { color: "text-weak" })]),
        ]),
      ),
  })

  ctx.AddCommand({
    id: "open",
    title: "Go usage: Toggle panel",
    group: "Go usage",
    slash: { name: "go-usage" },
    run: () => Layout.TogglePanel("usage"),
  })

  void refresh()
  Sessions.Changed.Connect(() => void refresh())
})
