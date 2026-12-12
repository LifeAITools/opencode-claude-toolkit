/**
 * anthropic-birth-placement — КАКОЙ организации Anthropic отдать НОВУЮ сессию.
 *
 * 🔴 СЛОВО ФАУНДЕРА 12.11.2026 (голос, тема 9090): «если оплачу ещё одну организацию —
 * балансировщик тот же, что у DeepSeek?»; «пятичасовое окно — первичный признак, но бывает
 * 5ч большое, а неделя почти исчерпана»; «динамика расходования, не просто у кого меньше»;
 * «ни в коем случае не менять на лету — сессия получила организацию и остаётся на ней».
 *
 * ДО ЭТОГО ФАЙЛА новая сессия получала организацию последнего входа Claude Code на машине
 * (`orgIdResolver.current()`), и второй оплаченный план не получал ни одной сессии.
 *
 * ЧТО ЗДЕСЬ, А ЧЕГО НЕТ:
 *  • Алгоритм — ТОТ ЖЕ `planPlacement`, что у дверей OpenDesign/Go (оба окна, скорость,
 *    маргинальная нагрузка, «связывает ли стена до сброса»). Своего не пишем.
 *  • Запас — `GET /api/oauth/usage` (без вызова модели; эталон Claude Code
 *    `services/api/usage.ts:55`), по каждой организации ЕЁ токеном.
 *  • Решение принимается ТОЛЬКО для сессии без пина. Пин, удержание и запрет миграции живут
 *    в `selectSessionToken` и не тронуты (рельса no-live-account-migration).
 *  • Сеть и время — параметрами: модуль чистый и проверяется без Anthropic.
 */
import { planPlacement, type PlacementOrg, type PlacementPlan, type PlacementWindow } from './placement.js'

/** Ответ `/api/oauth/usage` — только то, что читаем. */
export interface OauthUsageWindow { utilization: number | null; resets_at: string | null }
export interface OauthUsage {
  five_hour?: OauthUsageWindow | null
  seven_day?: OauthUsageWindow | null
  /** Остальные окна поставщика (по моделям: seven_day_opus, seven_day_sonnet…) — имена не фиксируем. */
  [other: string]: unknown
}

/** Показание запаса одной организации. `windows` пуст — не измерено (НЕ ноль). */
export interface OrgUsageReading {
  orgId: string
  windows: PlacementWindow[]
  measuredAt: number
  /**
   * Поставщик УЖЕ отказал этой организации (429 с retry-after): у окна может стоять 0.99, а
   * приходить будут отказы до самого сброса. Это знание о стене, а не оценка запаса —
   * поэтому оно запрещает посадку новой сессии, даже когда `util < 1`.
   */
  exhausted?: boolean
}

/**
 * 🔴 «ПОЧТИ ИСЧЕРПАНО» — ЭТО ТОЖЕ СТЕНА. У недельного окна 0.99 и сброс через 30 часов
 * поставщик отвечает 429 задолго до 1.00 (замер 14.11.2026: oeliseva при util7d 0.99 выдавала
 * 429 с retry-after 110 787 с). Для выбора новой сессии это не «лучше, чем у соседа», а
 * «сажать некуда». Порог назван здесь, а не размазан по коду.
 */
const WEEK_EFFECTIVELY_WALLED = 0.98
/** Окно исчерпано СЕЙЧАС: либо поставщик отказал, либо окно на 1.00, либо неделя у порога. */
export function windowIsWalled(reading: OrgUsageReading | undefined, nowMs: number): boolean {
  if (!reading) return false
  if (reading.exhausted === true) return true
  const resetInMs = (w: PlacementWindow): number => (typeof w.resetAt === 'number' ? w.resetAt - nowMs : Infinity)
  return reading.windows.some(w => {
    if (typeof w.util !== 'number') return false
    // 🔴 «СБРОСИТСЯ ЧЕРЕЗ ДЕСЯТЬ МИНУТ» — ДЛЯ РОЖДЕНИЯ ЭТО ВСЁ РАВНО СТЕНА (замер 15.11.2026,
    // 17:48:42Z). Новая сессия, посаженная за 12 минут до сброса недели oeliseva (util7d 1.00),
    // получила 429 на первом же ходе и не работала эти 12 минут — «снимается сама» верно для
    // того, кто ждёт, и неверно для того, кто только что родился. Прежняя редакция снимала
    // запрет для ЛЮБОГО сброса ближе часа — и держала в стене именно новорождённого.
    // Стена снимается только тогда, когда сброс УЖЕ прошёл: устарело само показание, а не стена.
    const cleared = resetInMs(w) <= 0
    if (w.util >= 1 && !cleared) return true
    if (w.name === 'week' && w.util >= WEEK_EFFECTIVELY_WALLED && !cleared) return true
    return false
  })
}

/** `utilization` приходит в процентах (замер 12.11: 30.0 при 30%). Перевод в долю 0..1. */
export function usageToWindows(u: OauthUsage | null | undefined): PlacementWindow[] {
  if (!u) return []
  const out: PlacementWindow[] = []
  const add = (name: string, w: OauthUsageWindow | null | undefined) => {
    if (!w || typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return
    const resetAt = w.resets_at ? Date.parse(w.resets_at) : NaN
    out.push({ name, util: Math.max(0, w.utilization / 100), resetAt: Number.isFinite(resetAt) ? resetAt : null })
  }
  add('5h', u.five_hour)
  add('week', u.seven_day)
  return out
}

/**
 * Недельные счётчики ПО МОДЕЛИ из ответа `/api/oauth/usage`, поле `limits[]` с `kind:
 * "weekly_scoped"` и `scope.model.display_name` (замер 27.11.2026: у elisevruslan общая неделя
 * 43%, а у Fable свой счётчик 86% — фаундер видел в панели 85%). В заголовках ответов модели
 * этого счётчика НЕТ, а общее `seven_day` его не заменяет: Fable упирается в стену на 100% СВОЕГО
 * счётчика при любой общей неделе. Только чтение: в выбор организации эти окна не идут, пока
 * владелец не решит иначе.
 */
export function modelScopedWeekly(u: OauthUsage | null | undefined): Array<{ model: string; util: number; resetAt: string | null }> {
  const limits = (u as { limits?: unknown } | null | undefined)?.limits
  if (!Array.isArray(limits)) return []
  const out: Array<{ model: string; util: number; resetAt: string | null }> = []
  for (const l of limits as Array<Record<string, any>>) {
    if (!l || l.kind !== 'weekly_scoped') continue
    const model = l.scope?.model?.display_name
    if (typeof model !== 'string' || !model || typeof l.percent !== 'number' || !Number.isFinite(l.percent)) continue
    out.push({ model, util: l.percent / 100, resetAt: typeof l.resets_at === 'string' ? l.resets_at : null })
  }
  return out
}

/**
 * Показание из ЗАГОЛОВКОВ настоящего ответа (`anthropic-ratelimit-unified-*`): доля уже 0..1,
 * сброс — epoch-секунды. Бесплатно и на каждом ходу, поэтому это основной источник; справочный
 * `/api/oauth/usage` — только для организаций без недавних ходов (у него свой, и, по замеру
 * 12.11.2026, общий на машину лимит частоты: retry-after дорос до 3300 с).
 */
export function headerSnapshotToWindows(snap: {
  utilization5h: number | null; utilization7d: number | null; resetAt: number | null; resetAt7d?: number | null
}): PlacementWindow[] {
  const out: PlacementWindow[] = []
  const ok = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v)
  if (ok(snap.utilization5h)) out.push({ name: '5h', util: Math.max(0, snap.utilization5h), resetAt: ok(snap.resetAt) ? snap.resetAt * 1000 : null })
  if (ok(snap.utilization7d)) out.push({ name: 'week', util: Math.max(0, snap.utilization7d), resetAt: ok(snap.resetAt7d) ? snap.resetAt7d * 1000 : null })
  return out
}

export interface BirthCandidate {
  orgId: string
  /** Организация ждёт нового входа (отозван refresh / запретила OAuth) — не кандидат. */
  needsRelogin: boolean
  /** Токен истёк и не обновился — не кандидат. */
  tokenAlive: boolean
}

export interface BirthPlacementInput {
  candidates: BirthCandidate[]
  readings: Map<string, OrgUsageReading>
  /** Живые пины по организациям — сколько сессий уже посажено. */
  pinsByOrg: Map<string, number>
  /**
   * ТЕКУЩАЯ скорость расхода окон организации (доля/час, src/placement-rate.ts). Нет функции или
   * `null` — расчёт берёт среднюю с начала окна, как раньше. 🔴 До 09.12.2026 это поле не
   * заполнял никто, и разгон новой волны агентов расчёт не видел.
   */
  recentRates?: (orgId: string) => Record<string, number> | null
  nowMs: number
  /** Показание старше этого — не измерение, а воспоминание. */
  maxReadingAgeMs: number
  seed: string
  /**
   * Веса ПИД (src/placement-control.ts) по организациям. Нет поля — выбор как раньше.
   * Вес 0 — тормоз: организация не кандидат. Больший вес — раньше в выборе (drain).
   */
  weights?: Map<string, { weight: number; mode: string; reason: string }>
  /**
   * 🔴 ЖЁСТКИЙ ТОРМОЗ (слово фаундера 17.11.2026, TG 89252: критерий качества — «агент отработал
   * полную сессию и не упёрся в 97% пятичасового окна»). Заторможенная организация выбывает, пока
   * есть незаторможенная, у которой НЕДЕЛЯ ниже порога стены: отступать на «лучшую по порядку»
   * больше нельзя, порядок решает только среди тех, кого тормоз пропустил. Недельная стена остаётся
   * ограничением: если все незаторможенные у недельной стены, берём прежний путь (мягкий).
   * `false` — прежнее поведение (тормоз отступает на равного или лучшего по порядку).
   */
  hardBrake?: boolean
  /**
   * 🔴 ПРЕДПОЧТЕНИЕ ОРГАНИЗАЦИИ (слово фаундера 11.12.2026, TG 105937, «Сначала relishev»): пока организация из
   * списка НЕ заторможена регулятором и не в стене, новая сессия идёт на неё, а не туда, где ранжир видит
   * большую недельную нужду. Нужно, когда недельный остаток одной организации сгорает раньше и его надо
   * выжечь. Тормоз (вес 0) и недельная стена сильнее предпочтения: оно ничего не обходит, а только ставит
   * организацию первой среди допущенных. Порядок в списке — порядок предпочтения. Нет поля — как раньше.
   * Режим `drain` для этого не годится: он считает прогноз до срока в днях и дважды ставил вес 0.
   */
  preferOrgs?: string[]
  /**
   * 🔴 СТЕНА, ПЕРЕЖИВШАЯ ПЕРЕЗАПУСК (слово фаундера 09.12.2026, TG 104418, задача 18d547e4). Организация,
   * про которую поставщик УЖЕ сказал «отказ до такого-то сброса» (src/org-wall-state.ts, хранится на диске),
   * не кандидат, даже если свежий замер окон выглядит пустым. Нет функции — прежнее поведение.
   */
  isWalled?: (orgId: string) => boolean
}

export interface BirthPlacementResult {
  /** Выбранная организация или `null` — решать нечем, оставить прежний выбор. */
  orgId: string | null
  plan: PlacementPlan | null
  /** Почему `null`: одна организация, никто не измерен, все исключены. */
  skipped: string | null
  /** Что решил регулятор (если участвовал) — для журнала. */
  control?: string
}

/**
 * Решение для НОВОЙ сессии. `null` в `orgId` — сознательное «не знаю», вызывающий оставляет
 * прежнее поведение. Кандидат без свежего измерения в план не идёт: неизмеренная организация
 * со `score = Infinity` встала бы ПЕРВОЙ, а «нечего сказать» не должно выигрывать.
 */
export function chooseBirthOrg(input: BirthPlacementInput): BirthPlacementResult {
  const eligible = input.candidates.filter(c => c.tokenAlive && !c.needsRelogin && !(input.isWalled?.(c.orgId) === true))
  if (eligible.length < 2) {
    return { orgId: null, plan: null, skipped: `живых организаций ${eligible.length} — выбирать не из чего` }
  }
  const orgs: PlacementOrg[] = []
  for (const c of eligible) {
    const r = input.readings.get(c.orgId)
    if (!r || r.windows.length === 0 || input.nowMs - r.measuredAt > input.maxReadingAgeMs) continue
    orgs.push({ name: c.orgId, windows: r.windows, activeAgents: input.pinsByOrg.get(c.orgId) ?? 0, weekGoal: true, recentRates: input.recentRates?.(c.orgId) ?? null })
  }
  // 🔴 СРАВНИВАТЬ ОДНУ С НИЧЕМ НЕЛЬЗЯ: если свежо измерена одна организация из двух живых,
  // «выбор» всегда отдавал бы её — даже на грани стены, — а неизмеренную морил бы голодом.
  // Меньше двух измеренных — прежнее поведение, и это названо.
  if (orgs.length < 2) {
    return { orgId: null, plan: null, skipped: `свежо измерено ${orgs.length} из ${eligible.length} — сравнивать не с чем` }
  }
  const plan = planPlacement(orgs, input.nowMs, input.seed)
  if (!plan.org) return { orgId: null, plan, skipped: plan.reason }
  if (!input.weights || input.weights.size === 0) return { orgId: plan.org.name, plan, skipped: null }

  // ── Регулятор поверх ранжира. Тормоз (вес 0) исключает организацию; из оставшихся годных
  // (не walled) первой идёт та, у кого БОЛЬШЕ вес — drain-организация, пока отстаёт от
  // траектории, и ровно пропорционально весу (детерминированно по seed), чтобы приток на неё
  // был долей, а не «всё или ничего». Равные веса — порядок planPlacement.
  // 🔴 ТОРМОЗ ОТСТУПАЕТ ТОЛЬКО НА РАВНЫЙ ИЛИ ЛУЧШИЙ (14.11.2026, TG 85936/85941). Регулятор ведёт
  // одно 5ч-окно; ранжир planPlacement видит ОБА окна. Затормозив relishev (5ч 0.77, неделя 0.56),
  // регулятор отдал все новые сессии oeliseva с НЕДЕЛЕЙ 0.99 — ранжир ставил её ниже. Поэтому
  // заторможенная организация выбывает, только если выше неё по ранжиру остаётся незаторможенная:
  // тогда отступ — на лучшую. Иначе тормоз гнал бы в стену ровно то, от чего он защищает.
  const live = plan.ranked.filter(a => a.verdict !== 'walled')
  const brakedOut = (a: typeof live[number]) => (input.weights!.get(a.name)?.weight ?? 1) <= 0
  const firstFree = live.findIndex(a => !brakedOut(a))
  // Недельная стена не отменяется жёстким тормозом: незаторможенная с неделей у порога — не выход.
  const weekOk = (a: typeof live[number]) => {
    const wk = input.readings.get(a.name)?.windows.find(w => w.name === 'week')
    return !(wk && typeof wk.util === 'number' && wk.util >= WEEK_EFFECTIVELY_WALLED && !(typeof wk.resetAt === 'number' && wk.resetAt <= input.nowMs))
  }
  const hardEscape = input.hardBrake === true && live.some(a => !brakedOut(a) && weekOk(a))
  const usable = hardEscape
    ? live.filter(a => !brakedOut(a) && weekOk(a))
    : live.filter((a, i) => !brakedOut(a) || (firstFree >= 0 && i < firstFree))
  const ctlText = [...input.weights].map(([o, w]) => `${o.slice(0, 8)} ${w.mode} w=${w.weight.toFixed(2)}`).join('; ')
  if (usable.length === 0) return { orgId: null, plan, skipped: 'регулятор затормозил все организации — прежний выбор', control: ctlText }
  // Предпочтение: первая по списку организация, которую тормоз и недельная стена пропустили (она уже в `usable`).
  if (input.preferOrgs && input.preferOrgs.length > 0) {
    for (const name of input.preferOrgs) {
      const hit = usable.find(a => (a.name === name || a.name.startsWith(name)) && weekOk(a))
      if (hit) return { orgId: hit.name, plan, skipped: null, control: ctlText }
    }
  }
  const drainers = usable.filter(a => input.weights!.get(a.name)?.mode === 'drain' && (input.weights!.get(a.name)?.weight ?? 0) > 0)
  if (drainers.length > 0) {
    const d = drainers[0]!
    const w = input.weights.get(d.name)!.weight
    // Доля притока = вес: псевдослучайно, но повторяемо по seed (номер сессии).
    let h = 0x811c9dc5
    for (let i = 0; i < input.seed.length; i++) { h ^= input.seed.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
    if ((h >>> 0) / 2 ** 32 < w) return { orgId: d.name, plan, skipped: null, control: ctlText }
    const other = usable.find(a => a.name !== d.name)
    if (other) return { orgId: other.name, plan, skipped: null, control: ctlText }
    return { orgId: d.name, plan, skipped: null, control: ctlText }
  }
  return { orgId: usable[0]!.name, plan, skipped: null, control: ctlText }
}

/**
 * 🔴 ЗАПАСНОЙ ВЫБОР, КОГДА СРАВНИВАТЬ НЕ С ЧЕМ (14.11.2026, TG 85966/85967).
 *
 * `chooseBirthOrg` честно возвращает `null`, когда свежих измерений меньше двух, и вызывающий
 * в этом случае оставляет сессию на АКТИВНОЙ организации — той, где стоял предыдущий вход.
 * Замер 11:13Z: у relishev измерению было ровно 90 мин (граница свежести), у oeliseva неделя
 * 100% — выбор вернул `null`, и новая сессия села прямо в стену: 38 отказов 429 за час.
 *
 * ЗДЕСЬ ВОЗРАСТ ЗАМЕРА РАБОТАЕТ ТОЛЬКО В СТОРОНУ ЗАПРЕТА. Старое показание «окно исчерпано»
 * достаточно, чтобы НЕ сажать новую сессию, и недостаточно, чтобы выбрать организацию по
 * запасу: выбираем не «лучшую», а «не худшую из тех, про кого известно, что они не в стене».
 * Окно, чей сброс уже прошёл, исчерпанным не считается — замер устарел вместе со стеной.
 *
 * `null` — защищать нечего (активная не в стене) или некуда уходить (все живые в стене);
 * в обоих случаях вызывающий остаётся на прежнем поведении, и это названо причиной.
 */
export function chooseNonWalledFallback(input: {
  candidates: BirthCandidate[]
  readings: Map<string, OrgUsageReading>
  /** Организация, на которой стоял предыдущий вход: её вызывающий оставит при `null`. */
  activeOrg: string | null
  nowMs: number
  seed: string
  /**
   * 🔴 ВТОРОЕ ОПРЕДЕЛЕНИЕ СТЕНЫ — СТОРОЖ ЗАПАСА (слово фаундера 07.12.2026: «почему он дал старую
   * организацию, на которой нет квоты, она упирается в 97%»). `windowIsWalled` зовёт стеной окно на
   * 1.00 или неделю у порога, а сторож запаса режет настоящие ходы уже с линии 0.95–0.97: сессия,
   * рождённая на такой организации, получает отказ на ПЕРВОМ ходе. Когда регулятор затормозил все
   * организации и выбор вернул «не знаю», «активная не в стене» оставляло её именно там (08:57:07Z,
   * berezovskaya 97%, при живой oeliseva). Вызывающий передаёт сюда ответ сторожа; нет функции —
   * прежнее поведение.
   */
  holdsNewTurns?: (orgId: string) => boolean
  /**
   * 🔴 ТОРМОЗ РЕГУЛЯТОРА — НЕ СТЕНА (07.12.2026 22:19–22:34Z, задача 3c0687fa). Тормоз — прогноз
   * «дотянут до 108% к сроку», а стена — окно, которое уже не принимает ходов. Раньше оба понятия
   * жили в `holdsNewTurns`, и когда активная стояла на неделе 100%, а единственная свободная была
   * лишь затормозена, ответ был «все в стене — остаёмся»: пять новых сессий осели на мёртвой.
   * Правило: затормозенная организация — запасной выход ТОЛЬКО когда активная в настоящей стене
   * («мёртвая хуже перегруженной»); незатормозенная свободная всегда предпочтительнее.
   * Нет функции — тормоз не различается (прежнее поведение).
   */
  brakedNow?: (orgId: string) => boolean
  /**
   * 🔴 НАСКОЛЬКО ЗАТОРМОЖЕНА (слово фаундера 09.12.2026, TG 104302: «вообще не сажать нельзя — сажать
   * туда, куда теоретически лучше, кто менее заторможен»). Прогноз расхода окна к сроку у регулятора
   * (1.81 = «дотянут до 181%»): МЕНЬШЕ — лучше. 12:00–12:40Z обе живые организации были затормозены,
   * активная berezovskaya с 181%, свободная oeliseva с 84%, а запасной выбор отвечал «тормоз против
   * тормоза ничего не даёт» и оставлял десять новых сессий на худшей. Нет функции — прежнее поведение.
   */
  brakeSeverity?: (orgId: string) => number | null
  /** Стена, пережившая перезапуск (src/org-wall-state.ts): третье определение стены рядом с окном и сторожем запаса. */
  isWalled?: (orgId: string) => boolean
}): { orgId: string | null; reason: string } {
  const { candidates, readings, activeOrg, nowMs } = input
  if (!activeOrg) return { orgId: null, reason: 'активная организация неизвестна — прежнее поведение' }
  const braked = (orgId: string): boolean => input.brakedNow?.(orgId) === true
  const wallOnly = (orgId: string): boolean =>
    windowIsWalled(readings.get(orgId), nowMs) || input.holdsNewTurns?.(orgId) === true || input.isWalled?.(orgId) === true
  // An organization whose subscription sign-in the provider disabled (`needsRelogin`) cannot serve a newborn
  // turn at all: measured 12.12.2026 — new sessions were held on oeliseva (35140078), every first call answered
  // 403 `oauth_not_allowed_for_organization`, and Sonnet became unreachable through the whole proxy. That is the
  // provider's own refusal, i.e. a wall by the same definition the status fact carries; the live organizations
  // behind it must take the newborn session instead.
  const activeNeedsRelogin = candidates.find(c => c.orgId === activeOrg)?.needsRelogin === true
  const activeWalled = wallOnly(activeOrg) || activeNeedsRelogin
  if (!activeWalled && !braked(activeOrg)) {
    return { orgId: null, reason: `активная ${activeOrg.slice(0, 8)} не в стене — прежнее поведение` }
  }

  const sev = (orgId: string): number | null => {
    const v = input.brakeSeverity?.(orgId)
    return typeof v === 'number' && Number.isFinite(v) ? v : null
  }
  const alive = candidates.filter(c => c.orgId !== activeOrg && c.tokenAlive && !c.needsRelogin)
  const notWalled = alive.filter(c => !wallOnly(c.orgId))
  const open = notWalled.filter(c => !braked(c.orgId))
  // Затормозенных берём, только когда активная в настоящей стене: тормоз против тормоза ничего не даёт.
  // Все свободные затормозены, а активная всего лишь затормозена (не стена): вообще не сажать нельзя, значит
  // садим туда, где прогноз ниже. Равенство или нет прогноза у кого-то — прежнее «остаёмся».
  let lessBraked = false
  let free = open.length > 0 ? open : (activeWalled ? notWalled : [])
  if (free.length === 0 && !activeWalled && notWalled.length > 0) {
    const activeSev = sev(activeOrg)
    const better = notWalled.filter(c => { const v = sev(c.orgId); return v !== null && activeSev !== null && v < activeSev })
    if (better.length > 0) {
      const best = Math.min(...better.map(c => sev(c.orgId)!))
      free = better.filter(c => sev(c.orgId) === best)
      lessBraked = true
    } else if (activeSev !== null && notWalled.every(c => sev(c.orgId) !== null)) {
      return { orgId: null, reason: `все затормозены, активная ${activeOrg.slice(0, 8)} менее затормозена (прогноз ${activeSev.toFixed(2)}) — остаёмся` }
    }
  }
  if (free.length === 0) {
    const why = alive.map(c => `${c.orgId.slice(0, 8)}: ${wallOnly(c.orgId) ? 'стена' : braked(c.orgId) ? 'затормозена регулятором' : 'свободна'}`).join(', ')
    return { orgId: null, reason: `все живые организации в стене или запрещены — остаёмся на активной (${why || 'других живых организаций нет'})` }
  }
  // Между известными и неизмеренными: известный запас решает первым, чтобы «нечего сказать»
  // не превратилось в «лучший выбор» (тот же принцип, что в planPlacement).
  const known = free.filter(c => (readings.get(c.orgId)?.windows.length ?? 0) > 0)
  const pool = known.length > 0 ? known : free
  const headroom = (orgId: string): number => {
    const r = readings.get(orgId)
    if (!r || r.windows.length === 0) return Infinity
    return Math.min(...r.windows.map(w => 1 - (typeof w.util === 'number' ? w.util : 1)))
  }
  const best = Math.max(...pool.map(c => headroom(c.orgId)))
  const tied = pool.filter(c => headroom(c.orgId) === best)
  // Повторяемо по номеру сессии: одновременные рождения не сходятся в одну организацию.
  let h = 0x811c9dc5
  for (let i = 0; i < input.seed.length; i++) { h ^= input.seed.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  const pick = tied[(h >>> 0) % tied.length]!
  return {
    orgId: pick.orgId,
    reason: `активная ${activeOrg.slice(0, 8)} ${activeWalled ? 'в стене' : 'затормозена'} — новая сессия уходит на ${pick.orgId.slice(0, 8)}` +
      (lessBraked ? ` (все затормозены, но эта менее затормозена: прогноз ${sev(pick.orgId)!.toFixed(2)} против ${sev(activeOrg)!.toFixed(2)} у активной)` : open.length === 0 ? ' (затормозена регулятором, но активная в настоящей стене)' : '') +
      (Number.isFinite(best) ? ` (худший запас ${(100 * best).toFixed(0)}%)` : ' (запас не измерен, но не в стене)'),
  }
}
