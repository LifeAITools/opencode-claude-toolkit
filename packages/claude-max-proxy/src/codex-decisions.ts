// Control-plane decisions. Inference still travels through the normal LiteLLM
// stream. No request text or credentials are kept in the decision journal.
import { Database } from 'bun:sqlite'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { firstInputGuard, type CacheFacts } from './codex-cold-guard'
import type { ResponsesRequest } from './spark-translate'

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
const growth = 4096
const valid = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s)
export interface Review {
  sid: string
  account: string
  bucket: string
  arm: string
  body: ResponsesRequest
  cache: CacheFacts
  limit: number
  guarded: boolean
  comparison?: import('./codex-forecast').Comparison
  forecast?: import('./codex-forecast').Forecast
  neighbour?: import('./codex-cache-header').BucketAudit['neighbour']
}
function describe(s: Review, at: number, previousUncertain?: string) {
  const { input, ...fixed } = s.body
  // The closing bracket moves on append. Full items are protected, including
  // role, type, tool call ids and literal UTF-8 bytes of the last item.
  const bytes = Buffer.from(JSON.stringify(input).slice(0, -1))
  const binding = hash(
    JSON.stringify([s.sid, 'codex', s.account, s.arm, s.bucket, fixed, s.cache.phase, s.cache.risk, s.limit]),
  )
  const card = {
    version: 1,
    previousUncertain,
    sessionId: s.sid,
    decisionId: randomUUID(),
    provider: 'codex',
    model: s.body.model,
    arm: s.arm,
    bucket: s.bucket,
    forecast: s.forecast, comparison: s.comparison,
    neighbour: s.neighbour ?? null,
    phase: s.cache.phase,
    reason: s.cache.risk.join(','),
    limit: s.limit,
    total: s.cache.estimatedTotal,
    fresh: s.cache.predictedFresh,
    maxFresh: s.cache.predictedFresh + firstInputGuard(growth)!.estimatedTokens,
    maxGrowth: growth,
    inputBytes: bytes.length,
    prefixHash: hash(bytes),
    createdAt: at,
    expiresAt: at + 30 * 60_000,
    match: s.cache.match ?? null,
    wireBytes: Buffer.byteLength(JSON.stringify(s.body)),
    toolBytes: Buffer.byteLength(JSON.stringify(s.body.tools ?? [])),
    instructionBytes: Buffer.byteLength(s.body.instructions ?? ''),
  }
  return { bytes, binding, card }
}
type Card = ReturnType<typeof describe>['card']
type Event = { card: Card; binding: string; state: string; ownerId?: string; accountHash?: string }
function key(dir: string, name: string) {
  const path = join(dir, name)
  try {
    writeFileSync(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
  } catch (e: any) {
    if (e.code !== 'EEXIST') throw e
  }
  const text = readFileSync(path, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/.test(text)) throw Error('invalid decision credential')
  return text
}
export class CodexDecisions {
  private db: Database
  private keys: string[]
  private tickets = new Map<string, { id: string; until: number }>()
  constructor(
    dir: string,
    private clock = Date.now,
    // Trusted session registry, never a caller assertion. No resolver => no recovery.
    private ownerOf?: (sid: string) => string | undefined,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.keys = [key(dir, 'reader'), key(dir, 'operator')]
    if (this.keys[0] === this.keys[1]) throw Error('decision roles must differ')
    const file = join(dir, 'events.sqlite')
    this.db = new Database(file)
    chmodSync(file, 0o600)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY,sid TEXT,at INTEGER,data TEXT);
      CREATE INDEX IF NOT EXISTS by_session ON events(sid,seq);`)
    // Approval is a short-lived in-process capability. Never restore one
    // from disk. An interrupted outbound POST needs manual reconciliation.
    for (const row of this.db
      .query('SELECT data FROM events WHERE seq IN (SELECT max(seq) FROM events GROUP BY sid)')
      .all() as { data: string }[]) {
      const e: Event = JSON.parse(row.data)
      if (e.state === 'armed') this.save(e, 'expired')
      if (e.state === 'sending') this.save(e, 'uncertain')
    }
    this.db.run('DELETE FROM events WHERE at<? AND seq NOT IN (SELECT max(seq) FROM events GROUP BY sid)', [
      clock() - 7 * 86400000,
    ])
  }
  close() {
    this.db.close()
  }
  private last(sid: string): Event | undefined {
    const row = this.db.query('SELECT data FROM events WHERE sid=? ORDER BY seq DESC LIMIT 1').get(sid) as {
      data: string
    } | null
    if (!row) return
    const e: Event = JSON.parse(row.data)
    if (
      (e.state === 'armed' && (this.tickets.get(sid)?.until ?? 0) <= this.clock()) ||
      (e.state === 'waiting' && e.card.expiresAt <= this.clock())
    ) {
      this.tickets.delete(sid)
      e.state = 'expired'
      this.save(e, 'expired')
    }
    return e
  }
  private save(e: Event, state: string) {
    this.db.run('INSERT INTO events(sid,at,data) VALUES(?,?,?)', [
      e.card.sessionId,
      this.clock(),
      JSON.stringify({ ...e, state }),
    ])
  }
  control = async (req: Request) => {
    const reply = (status: number, obj: object = {}) =>
      Response.json({ version: 1, ...obj }, { status, headers: { 'cache-control': 'no-store' } })
    if (
      req.headers.has('origin') ||
      req.method !== 'POST' ||
      req.headers.get('content-type') !== 'application/json'
    )
      return reply(403)
    const provided = Buffer.from(req.headers.get('authorization') ?? '')
    const role = this.keys.findIndex((k) => {
      const b = Buffer.from('Bearer ' + k)
      return b.length === provided.length && timingSafeEqual(b, provided)
    })
    if (role < 0) return reply(401)
    const data: any = await req.json().catch(() => null)
    const sid = data?.sessionId
    if (!valid(sid) || data.version !== 1) return reply(400)
    if ((data.op === 'capabilities' && role === 0) || (data.op === 'operator-ready' && role === 1))
      return reply(200, { enabled: true })
    const e = this.last(sid)
    if (!e || e.card.decisionId !== data.decisionId) return reply(410)
    if (data.op === 'read' && role === 0) return reply(200, { state: e.state, card: e.card })
    if (role !== 1) return reply(403)
    if (data.op === 'close-uncertain') {
      if (e.state !== 'uncertain') return reply(410)
      if (!valid(e.ownerId) || e.ownerId !== data.ownerId || this.ownerOf?.(sid) !== e.ownerId || !e.accountHash)
        return reply(403)
      this.tickets.delete(sid)
      this.save(e, 'closed-unknown')
      return reply(200, { state: 'closed-unknown', usage: null, requiresReview: true })
    }
    if (e.card.previousUncertain && (!e.ownerId || this.ownerOf?.(sid) !== e.ownerId)) return reply(403)
    if (data.op === 'revoke' && e.state === 'armed') {
      this.tickets.delete(sid)
      this.save(e, 'expired')
      return reply(200, { state: 'expired' })
    }
    if (e.state !== 'waiting' || e.card.expiresAt <= this.clock()) return reply(410)
    if (data.op === 'reject') {
      this.save(e, 'rejected')
      return reply(200, { state: 'rejected' })
    }
    if (data.op !== 'approve') return reply(400)
    this.save(e, 'armed')
    this.tickets.set(sid, { id: e.card.decisionId, until: Math.min(e.card.expiresAt, this.clock() + 15000) })
    return reply(200, { state: 'armed' })
  }
  // An admission decision was already made before the card was shown. A
  // concurrent sibling can fill that bucket during the 15 s retry window.
  // This hint never authorises a POST: check() still consumes the ticket and
  // verifies the account, exact body binding, growth and prefix hash.
  armedBucket(sid: string, prefix: string, count: number): number | undefined {
    const ticket = this.tickets.get(sid)
    if (!ticket || ticket.until <= this.clock()) return
    const event = this.last(sid)
    if (event?.state !== 'armed' || event.card.decisionId !== ticket.id || event.card.arm !== 'shared') return
    const index = Number(event.card.bucket.split(':').pop())
    if (Number.isSafeInteger(index) && index >= 0 && index < Math.min(64,count) &&
        event.card.bucket === prefix + ':' + index) return index
  }
  requiresReconciliation(sid: string): boolean {
    const e = this.last(sid)
    return !!e && (['sending', 'uncertain', 'closed-unknown'].includes(e.state) ||
      (e.state !== 'done' && !!e.card.previousUncertain))
  }
  check(s: Review) {
    if (!valid(s.sid)) return
    const old = this.last(s.sid)
    if (old && ['sending', 'uncertain'].includes(old.state)) return { hold: true }
    const ticket = this.tickets.get(s.sid)
    this.tickets.delete(s.sid)
    const previousUncertain = old?.state === 'closed-unknown' ? old.card.decisionId
      : old?.state === 'done' ? undefined : old?.card.previousUncertain
    if (!s.guarded && !ticket && !previousUncertain) return
    const ownerId = this.ownerOf?.(s.sid)
    const accountHash = hash(s.account)
    if (previousUncertain) {
      if (!old || !valid(ownerId) || old.ownerId !== ownerId || old.accountHash !== accountHash ||
          old.card.model !== s.body.model || old.card.bucket !== s.bucket || old.card.arm !== s.arm) return { hold: true }
      s = { ...s, forecast: undefined, cache: { ...s.cache, predictedFresh: s.cache.estimatedTotal,
        risk: [...s.cache.risk, 'previous_delivery_unknown'] } }
    }
    const { bytes, binding, card } = describe(s, this.clock(), previousUncertain)
    if (
      ticket &&
      old?.state === 'armed' &&
      ticket.id === old.card.decisionId &&
      ticket.until > this.clock()
    ) {
      const c = old.card
      const delta = bytes.length - c.inputBytes
      if (
        old.binding === binding &&
        delta >= 0 &&
        delta <= c.maxGrowth &&
        card.fresh <= c.maxFresh &&
        (delta === 0 || bytes[c.inputBytes] === 44) &&
        hash(bytes.subarray(0, c.inputBytes)) === c.prefixHash
      ) {
        this.save(old, 'sending')
        return { approved: true, id: c.decisionId, delta, fullReview: !!previousUncertain }
      }
    }
    this.save({ card, binding, state: 'waiting', ownerId, accountHash }, 'waiting')
    return { id: card.decisionId, mismatch: !!ticket || !!previousUncertain, fullReview: !!previousUncertain }
  }
  finish(sid: string, id: string, ok: boolean) {
    const e = this.last(sid)
    if (e?.card.decisionId === id && e.state === 'sending') this.save(e, ok ? 'done' : 'uncertain')
  }
}
