import { capacityDemand, pressure, HISTORY_MS, startupDemand, type Start } from './codex-pressure'
import { COLD_IDLE_MS } from './codex-cold-guard.js'
import type { ByteRef, ByteMatch } from './codex-bytes.js'
/**
 * Какой `session_id` дверь Codex отдаёт поставщику (слово фаундера 14.12.2026, TG 108035/108040).
 *
 * Чужие замеры (openclaw#192318, openai/codex#44716) и наш опыт говорят: кэш ChatGPT привязан к ЗАГОЛОВКУ session_id,
 * (это наблюдение, не гарантия). Для common-v2 согласуем также prompt_cache_key. Пока заголовок равен номеру сессии, новая сессия читает общую голову (~13k токенов) соседа
 * только случайно: 472 из 797 новых сессий (59%) на первом ходе не прочитали из кэша ничего.
 * Опыт 14.12 (research/codex-session-id-two-heads-probe.py): под ОДНИМ номером две разные головы друг друга не затирают.
 *
 * Сравнение на настоящем трафике: доля `percent` НОВЫХ сессий получает общий заголовок «модель», остальные как раньше.
 *   - Доля решается ХЭШЕМ номера сессии: без состояния, одна сессия всегда в одной группе, перезапуск прокси ничего не меняет.
 *   - Общее имя ТОЛЬКО по модели, без роли (слово фаундера 14.12, TG 108052): у всех профессий на одной модели общая голова
 *     ~13k токенов (замер 797 новых сессий: coding agent / reviewer / без метки читают одно и то же 13 056), поэтому делить их
 *     по ролям значило бы отнять у профессий шанс читать общее. Две разные головы под одним именем друг друга не затирают (опыт 14.12).
 *   - Внутренний номер сессии (сторож рождений, журнал, учёт) НЕ меняется: подменяется только строка, уходящая поставщику.
 *   - ТОЛЬКО новая сессия (рождена после включения) с известным размером. Стоимость проверяет отдельный страж перед отправкой.
 *     Группа решается один раз (реестр рождений хранит её на диске) и до конца жизни сессии
 *     не меняется — смена заголовка посреди разговора стоила бы холодной записи всего контекста.
 *   - DSH common-v2: для новых сессий с явной отметкой упаковщика commonFamily
 *     группирует переведённое начало. Полный хэш инструментов по-прежнему проверяет
 *     assessCodexInput. Старые имена и клиенты без отметки остаются на схеме ниже.
 *   - ВЁДРА (слово фаундера 14.12 «добавляй», договорено с владельцем dsh): общее имя = `shared:<модель>:<хэш ВСЕГО тела tools>:<ведро>`.
 *     Предел поставщика ~15 запросов в минуту на одно имя (документация обычного API; для подписки не проверен), поэтому поток модели
 *     распределяется по префиксу и нагрузке (без селектора — по хэшу сессии). Ведро решается один раз при рождении вместе с группой и не меняется.
 *     Хэш инструментов (а не длина и не список известных наборов) — чтобы третий набор сам получил своё ведро и не делил имя с чужой головой.
 *     buckets = 1 (по умолчанию) — одно ведро на набор инструментов, поведение как раньше, но с хэшем инструментов в имени.
 *   - percent = 0 (по умолчанию) — выключено, поведение прежнее. Откат — одна настройка CODEX_SHARED_SESSION_PERCENT.
 * Чистый модуль: ни сети, ни файлов.
 */
import { createHash } from 'node:crypto'

export type CacheArm = 'shared' | 'control' | 'off'

export interface CacheHeaderChoice {
  /** Что уходит поставщику заголовком `session_id`. */
  value: string
  /** Группа сравнения: shared — общий заголовок; control — как раньше, но в сравнении; off — сравнение выключено или не применимо. */
  arm: CacheArm
}

/** 0..99 из хэша номера сессии: одинаково при каждом вызове и после перезапуска. */
export function bucketOf(sessionId: string): number {
  const h = createHash('sha256').update(sessionId).digest()
  return ((h[0]! << 8) | h[1]!) % 100
}

/** Номер ведра 0..buckets-1 из ДРУГИХ байт хэша, чем группа (bucketOf берёт байты 0–1): ведро и группа не должны определяться одними и теми же битами. */
export function cacheBucketOf(sessionId: string, buckets: number): number {
  const n = Number.isFinite(buckets) ? Math.max(1, Math.min(64, Math.floor(buckets))) : 1
  if (n <= 1) return 0
  const h = createHash('sha256').update(sessionId).digest()
  return ((h[2]! << 8) | h[3]!) % n
}

// Conservative local horizon for completed requests. A match is a prediction, not a provider hit.
const RECENT_MS = COLD_IDLE_MS
const digest = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32)

// Cumulative UTF-8 fingerprints stop matching at the first differing block.
// Keep the exact digest too, including a short final block. Never retain prompt text.
function fingerprint(text: string) {
  const bytes = Buffer.from(text)
  const hash = createHash('sha256')
  const blocks: string[] = []
  for (let i = 0; i + 256 <= Math.min(bytes.length, 65536); i += 256) {
    hash.update(bytes.subarray(i, i + 256))
    blocks.push(hash.copy().digest('hex').slice(0, 32))
  }
  return { blocks, exact: digest(text), length: bytes.length }
}

export type Lineage = { trunk: string; parent: string | null; commonLayout?: true }

// A DSH common-v2 birth deliberately puts variable declarations at the end.
// Group on BOTH leading byte ranges, scoped by account, model (in the header)
// and tool choice. This is placement only: never discount first-turn risk.
// A version in the persisted bucket keeps legacy routes and keys immutable.
export function commonFamily(account: string, tools: unknown[], instructions: string, choice: unknown) {
  const t = Buffer.from(JSON.stringify(tools)), i = Buffer.from(instructions)
  if (t.length < 4096 || i.length < 1024) return
  return 'v2-' + createHash('sha256').update(JSON.stringify([account,choice ?? null]))
    .update(t.subarray(0,4096)).update(i.subarray(0,1024)).digest('hex').slice(0,24)
}
import { splitBucket } from './codex-dsh-layout.js'
export const commonBucket = (name:string) => splitBucket(name) || /^shared:[^:]+:v2-[0-9a-f]{24}:[0-9]+$/.test(name)
type Recent = { accountHash?: string; snapshot?: ByteRef; trunk?: string; at: number; name: string; head: ReturnType<typeof fingerprint> }

// One sample per completed session. Only hashes and lengths leave the selector.
export type BucketAudit = {
  capacity?: {base:number; ceiling:number; width:number; expanded:boolean; saturated:boolean; demand:ReturnType<typeof capacityDemand>}
  warmOverflow?: boolean // old persisted receipts only
  pressure?: ReturnType<typeof pressure>[]
  startup?: ReturnType<typeof startupDemand>
  winner?: {id:string; at:number; sha256:string}; reserved?:boolean
  at: number; cap: number; loads: number[]; selected: number
  neighbour?: {comparedInputBytes?:number} & Partial<Pick<ByteMatch,'toolPrefixBytes' | 'sameTools'>> & Pick<ByteMatch, 'instructionPrefixBytes' | 'inputPrefixBytes' | 'wirePrefixBytes' | 'sameInstructions'>
  candidates: Array<{ ageBand?:number; sameInstructions?:boolean; excluded?:boolean; bucket: number; id: string; toolPrefixBytes?: number; sameTools?: boolean; prefixBytes: number; inputPrefixBytes?: number; wirePrefixBytes?: number; exact: boolean; affinity: number; at: number }>
}

export class SharedNameLoad {
  // Keep the measurements independent of recent: subsequent turns replace the
  // session snapshot but must not overwrite the observed first-turn counter.
  private samples: import('./codex-forecast').Sample[]=[]
  readings(){return this.samples}
  observe(group:string,read:number){
    this.samples=[...this.samples.slice(-511),{at:this.now(),group,read}]
  }
  // The actual first call counts toward RPM immediately. Reserve only the
  // remaining startup calls, consuming one slot per real continuation.
  private starts: Start[]=[]
  private readonly hits = new Map<string, number[]>()
  private readonly recent = new Map<string, Recent>()
  constructor(private readonly now: () => number = () => Date.now()) {}

  snapshot() {
    const now = this.now()
    return {
      ...(this.samples.length && {samples:this.samples.filter(s=>now-s.at<RECENT_MS)}),
      ...(this.starts.length && {starts:this.starts.filter(s=>now-s.at<6*3600_000)}),
      hits: Array.from(this.hits, ([key, times]) => [key, this.trim(times, now)] as const).filter(([, times]) => times.length),
      recent: [...this.recent].filter(([, r]) => now - r.at < RECENT_MS),
    }
  }

  restore(data: ReturnType<SharedNameLoad['snapshot']>) {
    const now = this.now()
    this.samples=Array.isArray(data.samples)?data.samples.slice(-512).filter(s=>s && s.at<=now && now-s.at<RECENT_MS):[]
    this.starts=(data.starts??[]).slice(-512).filter(s=>s.at<=now && now-s.at<6*3600_000 && Number.isSafeInteger(s.left) && s.left>=0 && typeof s.name==='string' && (s.seen===undefined || Number.isSafeInteger(s.seen)))
    for (const [name, times] of data.hits) {
      const live = times.filter(t => t <= now && now - t < HISTORY_MS)
      if (live.length) this.hits.set(name, live)
    }
    for (const [id, r] of data.recent.slice(-512)) {
      if (r.at <= now && now - r.at < RECENT_MS && typeof r.name === 'string' && Array.isArray(r.head?.blocks)) this.recent.set(id, r)
    }
  }

  record(name: string, session?: string, reserve?:number, instructions?:string): void {
    const t = this.now()
    this.starts=this.starts.filter(s=>s.at<=t && t-s.at<6*3600_000).slice(-511)
    if(session && splitBucket(name)){
      const id=digest(session)
      const pending=this.starts.find(s=>s.id===id && s.name===name && t-s.at<60_000)
      if(pending) {
        pending.left=Math.max(0,pending.left-1)
        if(pending.seen!==undefined) pending.seen++
      }
      else if(reserve!==undefined && reserve>=1)this.starts.push({id,name,at:t,left:reserve-1,seen:1,cohort:digest(instructions??'')})
    }
    const a = this.hits.get(name) ?? []
    a.push(t)
    this.hits.set(name, this.trim(a, t))
    if (this.hits.size > 2000) {
      for (const [k, v] of this.hits) if (!this.trim(v, t).length) this.hits.delete(k)
    }
  }

  perMinute(name: string): number {
    return pressure(this.hits.get(name) ?? [],this.now(),1,false).rpm
  }

  complete(session: string, name: string, instructions: string, trunk?: string, snapshot?: ByteRef, accountHash?: string): void {
    const id = digest(session)
    this.recent.delete(id)
    this.recent.set(id, { accountHash, snapshot, trunk, at: this.now(), name, head: fingerprint(instructions) })
    if (this.recent.size > 512) this.recent.delete(this.recent.keys().next().value!)
  }

  pickBucket(namePrefix: string, buckets: number, cap: number, instructions = '', lineage?: Lineage, audit?: (view: BucketAudit) => void, compare?: (ref: ByteRef, name: string) => ByteMatch | undefined, accountHash?: string, approved?: number, maxBuckets=buckets): number {
    const n = Number.isFinite(buckets) ? Math.max(1, Math.min(64, Math.floor(buckets))) : 1
    const now = this.now()
    const startup=splitBucket(namePrefix+':0')?startupDemand(this.starts,now,namePrefix,digest(instructions),cap):undefined
    const ceiling=startup && Number.isFinite(maxBuckets) ? Math.max(n,Math.min(64,Math.floor(maxBuckets))) : n
    // A guard preview is read-only. Only record() and complete() keep extra
    // slots open after restart. Never retire a still-warm neighbour or drop
    // an armedBucket while its confirmation is travelling back through DSH.
    const pinned=approved!==undefined && Number.isInteger(approved) && approved>=0 && approved<ceiling
    let width=pinned?Math.max(n,approved+1):n
    const times:number[]=[]
    for(const r of this.recent.values()){
      if(r.at>now || now-r.at>=RECENT_MS || !r.name.startsWith(namePrefix+':'))continue
      const slot=Number(r.name.slice(namePrefix.length+1))
      if(Number.isInteger(slot) && slot<ceiling)width=Math.max(width,slot+1)
    }
    const all = Array.from({length:ceiling}, (_,i)=>{
      const key=namePrefix+':'+i
      const pending=this.starts.reduce((n,s)=>n+(s.name===key && s.at<=now && now-s.at<60_000?s.left:0),0)
      const hits=this.trim(this.hits.get(key)??[],now)
      if(hits.length || pending)width=Math.max(width,i+1)
      for(const t of hits)times.push(t)
      return pressure(hits,now,cap,splitBucket(key),pending)
    })
    const pressures=all.slice(0,width)
    // Try all compatible warm slots first. At the hard ceiling the existing
    // least-pressure fallback still admits work without moving live sessions.
    const saturated=pressures.every(p=>p.projected>cap)
    const expanded=!pinned && saturated && width<ceiling
    if(expanded)pressures.push(all[width]!)
    const capacity=startup && audit ? {base:n,ceiling,width:pressures.length,expanded,saturated,
      demand:capacityDemand(times,now,cap,now-HISTORY_MS)} : undefined
    const loads = pressures.map(p=>p.rpm)
    const projected = pressures.map(p=>p.projected)
    const min = Math.min(...projected)
    // Keep cold capacity available even after a confirmed cross-session
    // hit. TorqHub: one successful sample used to override 14/10 RPM.
    const admissible = (i:number) => projected[i]! <= cap || projected[i] === min
    // The local RPM target only applies to new choices. Like an existing
    // session, an already approved birth stays put. Still produce a fresh
    // comparison against that bucket for the diagnostic receipt.
    const reserved = approved !== undefined && loads[approved] !== undefined ? approved : undefined
    const head = fingerprint(instructions)
    let best = reserved ?? projected.findIndex((_,i)=>admissible(i))
    const candidates: BucketAudit['candidates'] = []
    let winner: BucketAudit['winner']
    let neighbour: BucketAudit['neighbour']
    let longestTools = -1
    let longest = -1, nearest = -1, latest = -1, bestBand = -1, same = false
    for (const [id, r] of this.recent) {
      if (now < r.at || now - r.at >= RECENT_MS || (accountHash && r.accountHash !== accountHash)) continue
      const i = Number(r.name.split(':').pop())
      if (r.name !== namePrefix + ':' + i || loads[i] === undefined) continue
      const excluded = reserved !== undefined ? i !== reserved : !admissible(i)
      if (excluded && !audit) continue
      const match = r.snapshot && compare?.(r.snapshot,r.name)
      const common = commonBucket(r.name)
      // No credit from metadata alone across toolsets. Require a verified
      // capture and the exact prefix bytes used to derive this family.
      const split = splitBucket(r.name)
      if (split && (!match?.sameTools || !match.sameKey || !match.sameChoice || !match.sameReasoning)) continue
      if (common && !split && (!match || !match.sameKey || !match.sameChoice ||
          (match.toolPrefixBytes ?? 0)<4096 || match.instructionPrefixBytes<1024)) continue
      if (!common && match && (!match.sameTools || !match.sameChoice)) continue
      const tools = common && match ? (match.sameTools ? Number.MAX_SAFE_INTEGER : match.toolPrefixBytes!) : 0
      let length = 0
      if (match) length = match.instructionPrefixBytes + (match.sameInstructions ? 1 : 0)
      else if (head.exact === r.head.exact) length = head.length + 1
      else {
        for (const [j, hash] of head.blocks.entries()) {
          if (hash !== r.head.blocks[j]) break
          length += 256
        }
      }
      // Translated bytes take precedence. Break ties by direct reference, family, then recency.
      const affinity = lineage?.parent === id ? 2 : lineage && lineage.trunk === r.trunk ? 1 : 0
      const inputPrefixBytes = split ? match?.sharedMessageBytes :
        match?.sameTools && match.sameInstructions ? match.inputPrefixBytes : undefined
      // The instructions tail is outside the cacheable input on Astra/Sol.
      if (split) length = 0
      // Keep parent/project locality on equal bytes before comparing age.
      // Within each age band prefer identical instructions, without chasing
      // every append. codex_quality.bucket_check verifies the same order.
      const band = !split || !inputPrefixBytes ? 0 : now-r.at<60_000 ? 2 : now-r.at<300_000 ? 1 : 0
      const identical = !!(split && inputPrefixBytes && match?.sameInstructions)
      if (audit) candidates.push({ ...(split && {ageBand:band,sameInstructions:identical}), ...(excluded && {excluded}), ...(common && {toolPrefixBytes: match?.toolPrefixBytes, sameTools:match?.sameTools}), inputPrefixBytes, wirePrefixBytes: match?.wirePrefixBytes, bucket: i, id, prefixBytes: Math.min(length, head.length),
        exact: (!common || match?.sameTools === true) && head.exact === r.head.exact, affinity, at: r.at })
      if (excluded) continue
      length += inputPrefixBytes ?? 0
      const closer = affinity!==nearest ? affinity>nearest : band!==bestBand ? band>bestBand :
        identical!==same ? identical : r.at>latest
      if (tools > longestTools || (tools === longestTools && (length > longest ||
          (length === longest && closer)))) {
        bestBand=band
        same=identical
        winner = match && r.snapshot ? {id,at:r.at,sha256:r.snapshot.sha256} : undefined
        longestTools = tools
        neighbour = match && {
          ...(common && {sameTools:match.sameTools, toolPrefixBytes:match.toolPrefixBytes, comparedInputBytes:match.inputPrefixBytes}),
          instructionPrefixBytes: match.instructionPrefixBytes,
          sameInstructions: match.sameInstructions,
          inputPrefixBytes: inputPrefixBytes ?? 0,
          wirePrefixBytes: match.wirePrefixBytes,
        }
        nearest = affinity
        best = i
        longest = length
        latest = r.at
      }
    }
    audit?.({ capacity, startup, pressure:pressures, ...(winner && {winner}), ...(reserved!==undefined && {reserved:true}), at: now, loads, cap, selected: Math.max(0, best), candidates, neighbour })
    return Math.max(0, best)
  }
  private trim(a: number[], t: number): number[] {
    let i = 0
    while (i < a.length && a[i]! <= t - HISTORY_MS) i++
    return i ? a.slice(i) : a
  }
}

export function chooseCacheSessionHeader(opts: {
  sessionId: string
  model: string
  /** Рождена ли сессия ПОСЛЕ включения сравнения (по реестру рождений). Старая живая сессия никогда не получает общее имя. */
  bornAfterEnable: boolean
  /** Грубый размер ТЕКУЩЕГО запроса в токенах; null — неизвестен (тогда в общую группу не берём). */
  approxTokens: number | null
  /** Не влияет на выбор (оставлено, чтобы вызов не менялся); общее имя только по модели. */
  role?: string | null
  percent: number
  /** Хэш (8 знаков) всего тела tools, уходящего поставщику; null — неизвестен (тогда общее имя без него и без вёдер: одно на модель). */
  toolsHash?: string | null
  /** Число вёдер на модель и набор инструментов; 1 — одно ведро. */
  buckets?: number
  /** Выбор ведра по нагрузке (заполнять по очереди); нет — ведро по хэшу номера сессии. Вызывается только для общей группы. */
  pickBucket?: (namePrefix: string) => number
}): CacheHeaderChoice {
  const { sessionId, model } = opts
  const percent = Number.isFinite(opts.percent) ? Math.max(0, Math.min(100, Math.floor(opts.percent))) : 0
  if (!sessionId || percent <= 0) return { value: sessionId, arm: 'off' }
  // Старая живая сессия или неизвестный размер: заголовок не трогаем и в сравнение не берём (ни shared, ни control).
  if (!opts.bornAfterEnable) return { value: sessionId, arm: 'off' }
  if (opts.approxTokens === null || !Number.isSafeInteger(opts.approxTokens) || opts.approxTokens < 0) return { value: sessionId, arm: 'off' }
  if (bucketOf(sessionId) < percent) {
    const th = opts.toolsHash ? `:${opts.toolsHash}` : ''
    const prefix = `shared:${model}${th}`
    const idx = opts.toolsHash ? (opts.pickBucket ? opts.pickBucket(prefix) : cacheBucketOf(sessionId, opts.buckets ?? 1)) : null
    return { value: idx === null ? prefix : `${prefix}:${idx}`, arm: 'shared' }
  }
  return { value: sessionId, arm: 'control' }
}
