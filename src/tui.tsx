/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { Show, createEffect, createSignal } from "solid-js"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

type Window = { utilization: number | null; resets_at: string | null }
type Usage = { primary?: Window | null; secondary?: Window | null }

// Shared by every OpenCode window, so only one of them calls the endpoint per interval.
// Never contains the token.
type Cache = {
  usage?: Usage
  fetchedAt?: number // last successful fetch
  attemptAt?: number // last attempt (or claim to be fetching), success or not
  error?: string // error from the last attempt, cleared on success
  blockedUntil?: number // no requests before this time (after a 429)
  backoffMs?: number // current 429 backoff
}

type Credential = { token: string; accountId?: string; expires?: number }

type StoredCredential = {
  integrationID?: string
  active?: boolean
  value?: {
    type?: string
    access?: string
    expires?: number
    metadata?: Record<string, unknown>
  }
}
type CredentialClient = { credential: { list(): Promise<StoredCredential[]> } }

type CodexWindow = {
  used_percent?: number | null
  limit_window_seconds?: number | null
  reset_after_seconds?: number | null
  reset_at?: number | null
}
type CodexUsage = {
  plan_type?: string | null
  rate_limit?: {
    allowed?: boolean | null
    limit_reached?: boolean | null
    primary_window?: CodexWindow | null
    secondary_window?: CodexWindow | null
  } | null
}

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
const MIN_GAP_MS = 60_000 // never more than one request per minute across all windows
const BACKOFF_MIN_MS = 5 * 60_000
const BACKOFF_MAX_MS = 30 * 60_000
const CACHE_FILE = join(
  process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
  "opencode-codex-usage",
  "usage.json",
)

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number,
  ) {
    super(status === 429 ? "rate limited" : `HTTP ${status}`)
  }
}

async function readCache(): Promise<Cache> {
  try {
    return JSON.parse(await readFile(CACHE_FILE, "utf8")) as Cache
  } catch {
    return {}
  }
}

async function writeCache(cache: Cache) {
  try {
    await mkdir(join(CACHE_FILE, ".."), { recursive: true })
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(cache))
    await rename(tmp, CACHE_FILE)
  } catch {
    // Cache is an optimisation; ignore write failures.
  }
}

function accountIdFromToken(token: string): string | undefined {
  try {
    const segment = token.split(".")[1]
    if (!segment) return undefined
    const claims = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as {
      chatgpt_account_id?: unknown
      organizations?: Array<{ id?: unknown }>
      "https://api.openai.com/auth"?: { chatgpt_account_id?: unknown }
    }
    const id =
      claims.chatgpt_account_id ??
      claims["https://api.openai.com/auth"]?.chatgpt_account_id ??
      claims.organizations?.[0]?.id
    return typeof id === "string" && id ? id : undefined
  } catch {
    return undefined
  }
}

// Reuses the ChatGPT subscription OAuth login stored by OpenCode for its `openai` provider.
// Reads it through the client API first (so it works with the credential store in newer
// OpenCode versions), then falls back to legacy on-disk logins.
async function readCredential(client: CredentialClient): Promise<Credential | undefined> {
  let hasOpenAI = false
  try {
    const entries = await client.credential.list()
    hasOpenAI = entries.some((entry) => entry.integrationID === "openai")
    const oauth = entries.filter((entry) => entry.integrationID === "openai" && entry.value?.type === "oauth")
    const entry = oauth.find((item) => item.active) ?? oauth[0]
    const token = entry?.value?.access
    if (typeof token === "string" && token) {
      const metadata = entry.value?.metadata
      const rawId = metadata?.accountID ?? metadata?.accountId
      const accountId = typeof rawId === "string" && rawId ? rawId : accountIdFromToken(token)
      const expires = typeof entry.value?.expires === "number" ? entry.value.expires : undefined
      return { token, accountId, expires }
    }
  } catch {
    // Older OpenCode versions or client errors: fall back to the on-disk login below.
  }

  if (!hasOpenAI) {
    const dir = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")
    try {
      const data = JSON.parse(await readFile(join(dir, "opencode", "auth.json"), "utf8")) as {
        openai?: { type?: string; access?: unknown; accountId?: unknown; expires?: unknown }
      }
      const token = data.openai?.type === "oauth" ? data.openai.access : undefined
      if (typeof token === "string" && token) {
        const accountId =
          typeof data.openai?.accountId === "string" && data.openai.accountId
            ? data.openai.accountId
            : accountIdFromToken(token)
        const expires = typeof data.openai?.expires === "number" ? data.openai.expires : undefined
        return { token, accountId, expires }
      }
    } catch {}
  }

  // Codex CLI login, if one exists.
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex")
  try {
    const data = JSON.parse(await readFile(join(codexHome, "auth.json"), "utf8")) as {
      tokens?: { access_token?: unknown; account_id?: unknown }
    }
    const token = data.tokens?.access_token
    if (typeof token === "string" && token) {
      const accountId =
        typeof data.tokens?.account_id === "string" && data.tokens.account_id
          ? data.tokens.account_id
          : accountIdFromToken(token)
      return { token, accountId }
    }
  } catch {}

  return undefined
}

function normalize(raw: CodexUsage, fetchedAt: number): Usage {
  const window = (w: CodexWindow | null | undefined): Window | null | undefined => {
    if (w == null) return w
    const utilization = typeof w.used_percent === "number" ? w.used_percent : null
    const resetAt =
      typeof w.reset_at === "number" && Number.isFinite(w.reset_at) && w.reset_at > 0
        ? w.reset_at * 1000
        : typeof w.reset_after_seconds === "number" && Number.isFinite(w.reset_after_seconds) && w.reset_after_seconds > 0
          ? fetchedAt + w.reset_after_seconds * 1000
          : undefined
    return {
      utilization,
      resets_at: resetAt === undefined ? null : new Date(resetAt).toISOString(),
    }
  }
  return {
    primary: window(raw.rate_limit?.primary_window),
    secondary: window(raw.rate_limit?.secondary_window),
  }
}

async function fetchUsage(client: CredentialClient): Promise<Usage> {
  const credential = await readCredential(client)
  if (!credential) throw new Error("no ChatGPT login found")
  // OpenCode refreshes the OAuth token during the next model request. Avoid a doomed 401
  // request; `credential.updated` triggers an immediate retry once the new token is stored.
  if (credential.expires !== undefined && credential.expires <= Date.now()) throw new Error("token expired")
  const headers: Record<string, string> = {
    Authorization: `Bearer ${credential.token}`,
    Accept: "application/json",
    "User-Agent": "opencode-codex-usage",
    originator: "opencode",
  }
  if (credential.accountId) headers["chatgpt-account-id"] = credential.accountId
  const res = await fetch(USAGE_URL, { headers })
  if (!res.ok) {
    const retryAfter = Number(res.headers.get("retry-after"))
    throw new HttpError(res.status, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0)
  }
  const raw = (await res.json()) as CodexUsage
  return normalize(raw, Date.now())
}

function untilReset(iso: string | null | undefined, now: number): string {
  if (!iso) return ""
  return duration(new Date(iso).getTime() - now)
}

function duration(ms: number): string {
  if (!(ms > 0)) return ""
  const m = Math.max(1, Math.round(ms / 60000))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h${m % 60 ? `${m % 60}m` : ""}`
  return `${Math.floor(h / 24)}d${h % 24 ? `${h % 24}h` : ""}`
}

export default Plugin.define({
  id: "codex-usage",
  setup(context) {
    const opts = context.options ?? {}
    const intervalMs = Math.max(60, Number(opts.intervalSeconds ?? 180)) * 1000
    const showReset = opts.showReset !== false
    const hideCost = opts.hideCost !== false
    const providers: string[] = Array.isArray(opts.providers) ? opts.providers.map(String) : ["openai"]

    // Only active while the prompt's selected model comes from a Codex / ChatGPT provider. Reactive.
    const isActive = () => {
      const id = context.ui.model.current()?.providerID
      return id !== undefined && providers.includes(id)
    }

    // OpenCode has no setting to hide the dollar amounts in its built-in footer. Both of them (session
    // cost and subagent "sub" cost) come from `data.session.cost()` and are omitted when it returns 0,
    // so report 0 while active and leave the rest of the footer untouched. `isActive()` is reactive, so
    // the amounts come back when another provider is selected. This wraps an object shared with the
    // host, which is not a documented extension point: if it stops working, the amounts just reappear.
    const session = context.data.session as { cost: (sessionID: string) => number }
    const originalCost = session.cost
    let masking = hideCost
    const maskedCost = (sessionID: string) => (masking && isActive() ? 0 : originalCost(sessionID))
    if (hideCost) {
      try {
        session.cost = maskedCost
      } catch {
        // Read-only in this OpenCode version: keep showing the amounts.
      }
    }

    const [usage, setUsage] = createSignal<Usage>()
    const [error, setError] = createSignal<string>()
    const [blockedUntil, setBlockedUntil] = createSignal(0)
    const [now, setNow] = createSignal(Date.now()) // ticks every minute so countdowns update
    let inflight = false

    const adopt = (c: Cache) => {
      if (c.usage) setUsage(c.usage)
      setError(c.error)
      setBlockedUntil(c.blockedUntil ?? 0)
      setNow(Date.now())
    }

    const isAuthError = (message: string | undefined) => message === "HTTP 401" || message === "token expired"

    // Reads the shared cache and only calls the endpoint when the cached result is older than
    // `maxAgeMs`, no other window has tried within the last minute, and we are not backing off
    // after a 429. `retryAuth` lets a credential refresh bypass the minute gap after a 401 or
    // local token-expiry error, since that request did not consume rate limit. Returns false if
    // it was skipped because of a 429 backoff.
    const refresh = async (maxAgeMs: number, retryAuth = false): Promise<boolean> => {
      if (inflight) return true
      inflight = true
      try {
        const t = Date.now()
        const cache = await readCache()
        adopt(cache)
        if ((cache.blockedUntil ?? 0) > t) return false
        if (t - (cache.fetchedAt ?? 0) < maxAgeMs) return true
        if (!(retryAuth && isAuthError(cache.error)) && t - (cache.attemptAt ?? 0) < MIN_GAP_MS) return true

        // Claim the slot before fetching so other windows don't fetch at the same time.
        await writeCache({ ...cache, attemptAt: t })
        try {
          const fresh = await fetchUsage(context.client)
          const next: Cache = { usage: fresh, fetchedAt: Date.now(), attemptAt: t }
          await writeCache(next)
          adopt(next)
        } catch (e) {
          const next: Cache = { ...cache, attemptAt: t, error: e instanceof Error ? e.message : String(e) }
          if (e instanceof HttpError && e.status === 429) {
            const backoff = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, (cache.backoffMs ?? 0) * 2))
            next.backoffMs = backoff
            next.blockedUntil = Date.now() + Math.max(backoff, e.retryAfterMs)
          }
          await writeCache(next)
          adopt(next)
        }
        return true
      } finally {
        inflight = false
      }
    }

    // Show the last known numbers right away (from any window), without a request.
    void readCache().then(adopt)

    // No network calls at all while another provider is selected. Ticking every minute lets
    // this window pick up results fetched by other windows; requests still happen at most
    // once per `intervalMs`.
    const timer = setInterval(() => {
      setNow(Date.now())
      if (isActive()) refresh(intervalMs)
    }, MIN_GAP_MS)
    const stopEvents = context.data.on(
      "session.execution.succeeded",
      () => isActive() && refresh(MIN_GAP_MS, true),
    )
    // Token refresh during a model request updates the OpenCode credential.
    const stopCredential = context.data.on("credential.updated", (event) => {
      if (event.data.integrationID === "openai" && isActive()) refresh(intervalMs, true)
    })

    const color = (pct: number | null | undefined) =>
      pct == null
        ? context.theme.text.muted
        : pct >= 90
          ? context.theme.text.feedback.error.base
          : pct >= 70
            ? context.theme.text.feedback.warning.base
            : context.theme.text.muted

    const Part = (props: { label: string; win: () => Window | null | undefined }) => {
      const pct = () => props.win()?.utilization
      const reset = () => (showReset ? untilReset(props.win()?.resets_at, now()) : "")
      return (
        <text fg={color(pct())}>
          {props.label} {pct() == null ? "–" : `${Math.round(pct()!)}%`}
          {reset() ? ` (${reset()})` : ""}
        </text>
      )
    }

    const errorText = () => {
      const wait = duration(blockedUntil() - now())
      return error() === "rate limited" && wait ? `rate limited, retry in ${wait}` : error()
    }

    const Status = () => {
      // Fetch as soon as a Codex / ChatGPT model gets selected (subject to the shared limits).
      createEffect(() => {
        if (isActive()) refresh(intervalMs)
      })
      return (
        <Show when={isActive()}>
          <box flexDirection="row" gap={1} flexShrink={0}>
            {error() && !usage() ? (
              <text fg={context.theme.text.muted}>Codex usage: {errorText()}</text>
            ) : (
              <>
                <Part label="5h" win={() => usage()?.primary} />
                <Part label="wk" win={() => usage()?.secondary} />
                {/* Last request failed: the numbers shown are from an earlier fetch. */}
                <Show when={error()}>
                  <text fg={context.theme.text.muted}>(stale)</text>
                </Show>
              </>
            )}
          </box>
        </Show>
      )
    }

    // Appended to "prompt.footer" (not ".status") so it is the last item on the footer row:
    // the built-in scripts/subagents/shells counts and context info render to its left,
    // and this text stays anchored at the right edge instead of shifting as they appear.
    const slot = context.ui.slot({ append: "prompt.footer", render: () => <Status /> })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "codex-usage.refresh",
          title: "Refresh Codex usage",
          group: "Codex usage",
          palette: true,
          slash: { name: "codex-usage" },
          run: async () => {
            // Manual refresh still honours the shared one-per-minute limit and any 429 backoff.
            const ran = await refresh(MIN_GAP_MS)
            const u = usage()
            const numbers = `5h: ${u?.primary?.utilization ?? "–"}% · week: ${u?.secondary?.utilization ?? "–"}%`
            context.ui.toast.show({
              title: "Codex usage",
              message: !ran
                ? `Rate limited, retrying in ${duration(blockedUntil() - Date.now()) || "a moment"}. Last: ${numbers}`
                : error()
                  ? `Error: ${errorText()}${u ? `. Last: ${numbers}` : ""}`
                  : numbers,
            })
          },
        },
      ],
    }))

    return () => {
      clearInterval(timer)
      stopEvents()
      stopCredential()
      if (typeof slot === "function") slot()
      // Another plugin may have wrapped our function since, so switch it off even if we can't unwrap it.
      masking = false
      if (session.cost === maskedCost) session.cost = originalCost
    }
  },
})
