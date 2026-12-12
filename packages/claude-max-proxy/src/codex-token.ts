/**
 * Codex token store — the ChatGPT subscription login behind the `/codex` door (12.12.2026, founder's word TG 106809/106813).
 *
 * The auth file is the one written by the device-code login (LiteLLM format: access_token, refresh_token,
 * id_token, expires_at [seconds], account_id). Its ONLY writer is the proxy: the refresh token is single-use,
 * so a second writer (the Codex app, another process) would rotate it and lock the first one out. The Codex
 * app keeps its own `~/.codex/auth.json` and never touches this file.
 *
 * 🔴 NO DEVICE-CODE LOGIN FROM THE PROXY, EVER. On any auth failure this store throws a named error at once.
 * Measured 12.12.2026 (rehearsal, same image, `chatgpt/*` routes without an auth file): LiteLLM's own
 * authenticator falls back to the device-code poll, sleeps up to 15 minutes inside the only worker and the
 * whole mediator front stops answering. The front must never depend on this token being valid.
 * Reference for the refresh shape: litellm/llms/chatgpt/authenticator.py `_refresh_tokens` (itself derived
 * from openai/codex) — the login was issued under the same client_id, so the refresh has to use it too.
 *
 * Pure storage + one HTTP call: injected `fetchImpl` / `now` make it testable without a provider.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const CODEX_TOKEN_SKEW_MS = 120_000
const OPENAI_AUTH_CLAIM = 'https://api.openai.com/auth'

export interface CodexAuth {
  accessToken: string
  refreshToken: string | null
  idToken: string | null
  /** Epoch SECONDS — the unit the login file uses. null = unknown. */
  expiresAt: number | null
  accountId: string | null
  /** Login email from the id_token claims; for logs and the quota picture, never sent upstream. */
  email: string | null
}

export type CodexAuthErrorCode = 'missing' | 'refresh_failed'

export class CodexAuthError extends Error {
  constructor(message: string, readonly code: CodexAuthErrorCode, readonly status: number | null = null) {
    super(message)
    this.name = 'CodexAuthError'
  }
}

export function jwtClaims(token: string): Record<string, unknown> | null {
  try {
    const seg = token.split('.')[1]
    if (!seg) return null
    const json = Buffer.from(seg + '='.repeat((4 - (seg.length % 4)) % 4), 'base64url').toString('utf8')
    const claims = JSON.parse(json)
    return claims && typeof claims === 'object' ? claims : null
  } catch {
    return null
  }
}

function claimString(claims: Record<string, unknown> | null, group: string, key: string): string | null {
  const g = claims?.[group]
  const v = g && typeof g === 'object' ? (g as Record<string, unknown>)[key] : undefined
  return typeof v === 'string' && v ? v : null
}

export function parseCodexAuth(raw: unknown): CodexAuth | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.access_token !== 'string' || !r.access_token) return null
  const expRaw = r.expires_at
  const expiresAt = typeof expRaw === 'number' && Number.isFinite(expRaw) ? expRaw : null
  const idToken = typeof r.id_token === 'string' && r.id_token ? r.id_token : null
  const claims = jwtClaims(idToken ?? r.access_token)
  return {
    accessToken: r.access_token,
    refreshToken: typeof r.refresh_token === 'string' && r.refresh_token ? r.refresh_token : null,
    idToken,
    expiresAt,
    accountId: typeof r.account_id === 'string' && r.account_id ? r.account_id
      : claimString(claims, OPENAI_AUTH_CLAIM, 'chatgpt_account_id'),
    email: typeof claims?.email === 'string' && claims.email ? claims.email : null,
  }
}

export function readCodexAuth(path: string): CodexAuth | null {
  if (!existsSync(path)) return null
  try {
    return parseCodexAuth(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return null
  }
}

/** Fresh = usable without a refresh. Unknown expiry counts as stale: a token nobody dated is not trusted. */
export function isCodexAuthFresh(auth: CodexAuth, nowMs: number, skewMs = CODEX_TOKEN_SKEW_MS): boolean {
  const expSec = typeof auth.expiresAt === 'number' ? auth.expiresAt : jwtClaims(auth.accessToken)?.exp
  return typeof expSec === 'number' && Number.isFinite(expSec) && nowMs < expSec * 1000 - skewMs
}

/**
 * Пауза после НЕУДАЧНОГО принудительного обновления. Ключ обновления у поставщика одноразовый и единственный на весь
 * флот: повторять попытку каждую секунду значило бы долбить его впустую и тем самым гарантировать вход заново.
 */
export const CODEX_FORCE_REFRESH_COOLDOWN_MS = 5 * 60_000

export interface CodexTokenDeps {
  authPath: string
  tokenUrl: string
  clientId: string
  fetchImpl?: typeof fetch
  skewMs?: number
  now?: () => number
  onRefreshed?: (auth: CodexAuth) => void
}

export class CodexTokenStore {
  private inflight: Promise<CodexAuth> | null = null
  private forceInflight: Promise<CodexAuth> | null = null
  private lastForceFailureAt = 0
  private readonly skewMs: number
  private readonly now: () => number
  private readonly fetchImpl: typeof fetch

  constructor(private readonly deps: CodexTokenDeps) {
    this.skewMs = deps.skewMs ?? CODEX_TOKEN_SKEW_MS
    this.now = deps.now ?? (() => Date.now())
    this.fetchImpl = deps.fetchImpl ?? fetch
  }

  /** Current record straight from disk; the file is re-read on every call so rotation by this process is visible at once. */
  read(): CodexAuth {
    const auth = readCodexAuth(this.deps.authPath)
    if (!auth) {
      throw new CodexAuthError(
        `Codex auth file is missing or has no access_token: ${this.deps.authPath} — sign the door in again (device code)`,
        'missing',
      )
    }
    return auth
  }

  /** Usable login, refreshing once when stale. Concurrent callers share one refresh (the refresh token is single-use). */
  async get(): Promise<CodexAuth> {
    const current = this.read()
    if (isCodexAuthFresh(current, this.now(), this.skewMs)) return current
    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => { this.inflight = null })
    }
    return this.inflight
  }

  /**
   * ПОСТАВЩИК ОТОЗВАЛ КЛЮЧ, ПОКА ПО КАЛЕНДАРЮ ОН ЕЩЁ ЖИВОЙ (12.12.2026, смена плана ChatGPT: 103 отказа за полчаса,
   * 401 «token_expired» при сроке до 22.12). `get()` верит только календарю, поэтому такой ключ дверь слала бы до
   * конца срока. Образец — `handleOrg401` у Anthropic (force-on-401): сначала перечитать диск — если там уже ДРУГОЙ
   * ключ (обновил сосед), взять его и не тратить одноразовый ключ обновления; иначе обновить ОДИН раз.
   *
   * Параллельные отказы делят одно обновление. После неудачи — пауза (CODEX_FORCE_REFRESH_COOLDOWN_MS): повтор
   * сразу ничего не даёт, а ключ одноразовый. Вход человеком (device code) этим не заменяется: если ключ
   * обновления тоже отозван, будет `CodexAuthError('refresh_failed')`.
   */
  async forceRefresh(failedAccessToken: string): Promise<CodexAuth> {
    const current = this.read()
    if (current.accessToken !== failedAccessToken) return current        // сосед уже обновил: берём его, ничего не тратим
    if (this.forceInflight) return this.forceInflight
    if (this.lastForceFailureAt && this.now() - this.lastForceFailureAt < CODEX_FORCE_REFRESH_COOLDOWN_MS) {
      throw new CodexAuthError(
        'Codex token was rejected by the provider and a forced refresh failed moments ago — cooldown, sign the door in again if it persists',
        'refresh_failed',
      )
    }
    this.forceInflight = this.refreshForced().finally(() => { this.forceInflight = null })
    return this.forceInflight
  }

  private async refreshForced(): Promise<CodexAuth> {
    try {
      return await this.refresh(true)
    } catch (err) {
      this.lastForceFailureAt = this.now()
      throw err
    }
  }

  private async refresh(force = false): Promise<CodexAuth> {
    const auth = this.read()
    if (!force && isCodexAuthFresh(auth, this.now(), this.skewMs)) return auth
    if (!auth.refreshToken) {
      throw new CodexAuthError('Codex access token expired and the auth file carries no refresh_token — sign the door in again', 'refresh_failed')
    }
    let res: Response
    try {
      res = await this.fetchImpl(this.deps.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: this.deps.clientId,
          grant_type: 'refresh_token',
          refresh_token: auth.refreshToken,
          scope: 'openid profile email',
        }),
        signal: AbortSignal.timeout(30_000),
      })
    } catch (err: any) {
      throw new CodexAuthError(`Codex token refresh unreachable: ${err?.message ?? err}`, 'refresh_failed')
    }
    if (!res.ok) {
      throw new CodexAuthError(`Codex token refresh failed (HTTP ${res.status})`, 'refresh_failed', res.status)
    }
    const body = await res.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body.access_token !== 'string' || !body.access_token || typeof body.id_token !== 'string') {
      throw new CodexAuthError('Codex token refresh response is missing access_token/id_token', 'refresh_failed')
    }
    const exp = jwtClaims(body.access_token)?.exp
    const idClaims = jwtClaims(body.id_token)
    const next: CodexAuth = {
      accessToken: body.access_token,
      // The provider rotates the refresh token; an absent one means "keep the current".
      refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : auth.refreshToken,
      idToken: body.id_token,
      expiresAt: typeof exp === 'number' && Number.isFinite(exp) ? exp : null,
      accountId: claimString(idClaims, OPENAI_AUTH_CLAIM, 'chatgpt_account_id') ?? auth.accountId,
      email: typeof idClaims?.email === 'string' && idClaims.email ? idClaims.email : auth.email,
    }
    this.persist(next)
    this.deps.onRefreshed?.(next)
    return next
  }

  /** temp + rename, owner-only: a half-written file must never replace a working login. */
  private persist(auth: CodexAuth): void {
    mkdirSync(dirname(this.deps.authPath), { recursive: true, mode: 0o700 })
    const tmp = `${this.deps.authPath}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({
      access_token: auth.accessToken,
      refresh_token: auth.refreshToken,
      id_token: auth.idToken,
      expires_at: auth.expiresAt,
      account_id: auth.accountId,
    }), { mode: 0o600 })
    renameSync(tmp, this.deps.authPath)
  }
}
