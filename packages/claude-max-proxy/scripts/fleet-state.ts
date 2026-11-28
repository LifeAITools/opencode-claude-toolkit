#!/usr/bin/env bun
/**
 * fleet-state — одна сводка «где что упёрлось» по всем организациям Anthropic.
 *
 * Зачем: каждый раз отвечать фаундеру приходилось заново собирать картину из
 * четырёх мест (организации, правило посадки, сессии, журнал) — и ошибаться
 * (путали организации, смотрели не ту сессию). Здесь всё читается разом и
 * только чтение: ничего не переключает, не снимает прогрев, не тратит запросы к модели.
 *
 *   bun scripts/fleet-state.ts            # организации, правило посадки, сессии
 *   bun scripts/fleet-state.ts --weekly   # + недельный счётчик по модели (Fable) —
 *                                         #   идёт в общий лимит oauth/usage, зови не чаще раза в час
 *   bun scripts/fleet-state.ts --model fable   # только сессии этой модели
 *
 * Время печатается местное (UTC+2 у фаундера) И UTC — фаундер читает местное.
 * Каждое число несёт предмет и возраст (рельс number-carries-subject-and-age).
 */
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'

const PROXY = process.env.PROXY_URL ?? 'http://127.0.0.1:5050'
const LOG = `${homedir()}/.claude-local/claude-max-proxy.log`
const PLACEMENT = `${homedir()}/.claude-local/placement.json`
const FOUNDER_OFFSET_H = 2
const args = process.argv.slice(2)
const WEEKLY = args.includes('--weekly')
const modelFilter = args.includes('--model') ? args[args.indexOf('--model') + 1] : null

type Org = {
  orgId: string; accountEmail: string; status: string; util5h: number | null; util7d: number | null
  reset5hAt: string | null; reset7dAt: string | null; windowsSource: string; windowsAt: string | null
}
type Sess = {
  sessionId: string; model: string | null; firstSeenAt: number; lastRequestAt: number
  lastWarmAt: number; cacheWarmUntil: number; kaState: string
}

const pct = (v: number | null | undefined) => (v == null ? '—' : `${Math.round(v * 100)}%`)
const hhmm = (ms: number) => {
  const d = new Date(ms)
  const loc = new Date(ms + FOUNDER_OFFSET_H * 3600_000)
  const f = (x: Date) => x.toISOString().slice(5, 16).replace('T', ' ')
  return `${f(loc)} местн. (${f(d).slice(6)}Z)`
}
const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60000)
  return m < 90 ? `${m} мин` : `${(m / 60).toFixed(1)} ч`
}
const j = async (path: string, init?: RequestInit) => {
  const r = await fetch(`${PROXY}${path}`, { ...init, signal: AbortSignal.timeout(25_000) })
  return r.json() as Promise<any>
}

async function main() {
  const now = Date.now()
  console.log(`# fleet-state · замер ${hhmm(now)} · прокси ${PROXY}\n`)

  const { orgs } = (await j('/admin/orgs')) as { orgs: Org[] }
  let placement: any = {}
  if (existsSync(PLACEMENT)) placement = JSON.parse(readFileSync(PLACEMENT, 'utf8'))
  const orgModels: Record<string, string[]> = placement.orgModels ?? {}

  console.log('## Организации (окна 5ч / неделя; откуда цифра и когда снята)')
  const weekly: Record<string, any[]> = {}
  for (const o of orgs) {
    const short = o.orgId.slice(0, 8)
    if (WEEKLY && o.status !== 'forbidden') {
      try {
        const r = await j('/admin/orgs/remeasure', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ org: o.orgId }),
        })
        if (r.ok) weekly[short] = r.modelWeekly ?? []
      } catch { /* тихо: строка покажет «—» */ }
    }
    const allowed = orgModels[short]
    const src = o.windowsAt ? `${o.windowsSource}, ${ago(Date.parse(o.windowsAt))} назад` : o.windowsSource
    console.log(`- ${short} ${o.accountEmail} · статус ${o.status} · 5ч ${pct(o.util5h)} (сброс ${o.reset5hAt ? hhmm(Date.parse(o.reset5hAt)) : '—'}) · неделя ${pct(o.util7d)} (сброс ${o.reset7dAt ? hhmm(Date.parse(o.reset7dAt)) : '—'}) · [${src}]`)
    console.log(`    допущены модели: ${allowed ? allowed.join(', ') : 'любые'}`)
    for (const m of weekly[short] ?? []) console.log(`    недельный счётчик ${m.model}: ${pct(m.util)} (сброс ${hhmm(Date.parse(m.resetAt))}) [только что]`)
  }
  if (!WEEKLY) console.log('  (недельный счётчик Fable не запрашивался: добавь --weekly)')

  console.log(`\n## Правило посадки (placement.json): режим охраны моделей = ${placement.modelGuardScope ?? '—'}; включено = ${placement.enabled}`)

  // организация каждой сессии — последняя строка журнала с её номером и org=
  const logSess: Record<string, { org: string; disarm?: string; disarmAt?: string }> = {}
  if (existsSync(LOG)) {
    for (const raw of readFileSync(LOG, 'utf8').split('\n')) {
      if (!raw.includes('sessionId=')) continue
      const l = raw.replace(/\x1b\[[0-9;]*m/g, '')
      const sid = /sessionId=(\S+)/.exec(l)?.[1]
      if (!sid) continue
      const org = /\borg(?:Id)?=([a-f0-9]{8})/.exec(l)?.[1]
      const e = (logSess[sid] ??= { org: '?' })
      if (org) e.org = org
      if (l.includes('KA_DISARM')) {
        e.disarm = /reason=([a-z_0-9]+)/.exec(l)?.[1]
        e.disarmAt = l.slice(0, 8)
      }
    }
  }

  const { sessions } = (await j('/admin/sessions')) as { sessions: Sess[] }
  const rows = sessions
    .filter(s => !modelFilter || (s.model ?? '').includes(modelFilter))
    .sort((a, b) => b.lastRequestAt - a.lastRequestAt)
  console.log(`\n## Сессии${modelFilter ? ` (модель ~${modelFilter})` : ''}: ${rows.length}`)
  console.log('  номер · модель · организация · прогрев · последний настоящий ход · кэш · почему снят')
  for (const s of rows) {
    const ls = logSess[s.sessionId]
    const warm = s.cacheWarmUntil > now
    const cache = warm ? `тёплый ещё ${Math.round((s.cacheWarmUntil - now) / 60000)} мин` : `мёртв ${ago(s.cacheWarmUntil)}`
    console.log(`- ${s.sessionId.slice(0, 26)} · ${(s.model ?? '?').replace('claude-', '')} · ${ls?.org ?? '?'} · ${s.kaState} · ход ${ago(s.lastRequestAt)} назад · ${cache}${s.kaState === 'disarmed' && ls?.disarm ? ` · ${ls.disarm} в ${ls.disarmAt}Z` : ''}`)
  }
  console.log('\nЧитать так: «кэш мёртв» считается от последнего прогрева ИЛИ хода, а не от последнего настоящего хода.')
}

main().catch(e => { console.error('fleet-state: не удалось —', e?.message ?? e); process.exit(1) })
