import { recordRoute } from '../served-route.js'
/**
 * Anthropic module — POST /v1/messages passthrough with subscription enrichment.
 *
 * Native CC clients pass through unchanged. Third-party Anthropic SDK clients
 * get enrichment (betas, billing, metadata, cache markers) making their
 * requests indistinguishable from native CC.
 */

import type { ProxyModule, ModuleContext, RouteDefinition } from '../module.js'
import { extractSessionIdFromBody, cacheInjectionDisabled } from '@life-ai-tools/claude-code-sdk'
import { resolveSessionIdentity, toEngineIdSource, readAnthropicSessionHeader } from '../session-identity.js'
import { serveSparkRequest } from './spark-responses.js'
import { isSparkModel } from '../spark-translate.js'
import { enrichAnthropicRequest , clampEffortIfThinkingDisabled } from '../openai-translate.js'
import { captureBody } from '../body-capture.js'
import { resolvePidFromPort as resolvePidFromPeerPort } from '../session-tracker.js'
import { parkedReason } from '../parked-models.js'

/**
 * Единственная форма усилия, которую движок может понизить. Всё остальное
 * разбирать незачем — см. развёрнутое обоснование на месте применения.
 */
export const EFFORT_ABOVE_HIGH_RE = /"effort"\s*:\s*"(xhigh|max)"/

/**
 * Вторая форма, которую движок правит: `thinking:{type:"disabled"}` у модели, которая
 * без размышления не работает вовсе (fable-5/5-1, opus-5-5 — там это 400 при ЛЮБОМ
 * усилии, так что первой проверки мало). Без слова "disabled" в теле правки не будет.
 */
export const THINKING_DISABLED_RE = /"type"\s*:\s*"disabled"/

let ctx: ModuleContext

export function createAnthropicModule(): ProxyModule {
  const routes: RouteDefinition[] = [
    {
      method: 'POST',
      path: '/v1/messages',
      handler: async (req, server) => {
        const peer = server.requestIP(req)
        const srcPort = peer?.port ?? null
        const sourcePid = srcPort ? resolvePidFromPeerPort(srcPort) : null

        const headers: Record<string, string> = {}
        req.headers.forEach((v, k) => { if (k.toLowerCase() !== 'x-api-key') headers[k] = v })

        const rawBody = await req.arrayBuffer()
        const rawBodyStr = new TextDecoder().decode(rawBody)

        // ── WHO IS ASKING — two doors, then honesty ──────────────────
        // The header is the front door. An Agent-SDK-spawned agent has no
        // header but still carries its session UUID inside `metadata.user_id`,
        // so the body is the second door — `extractSessionIdFromBody` was
        // written and tested for exactly this and then sat with no caller,
        // because the wiring only ever existed as a hand-edit in the DEPLOYED
        // copy and the first manifest deploy erased it (Rule #15).
        //
        // When BOTH doors are shut the request is genuinely unnamed — a
        // stateless one-shot call, not a lost agent (measured: of the anon
        // requests whose bodies were captured, not one carried a recoverable
        // id). It is forwarded, and `idSource: 'none'` tells the client to
        // serve it WITHOUT arming keepalive: an id minted per request can
        // never be matched again, so its cache slot would be warmed forever
        // for nobody.
        // Правило одно на все двери — `resolveSessionIdentity` (FR-19/D3):
        // заголовок → тело → честное «не опознан». У двери Anthropic носитель
        // есть и в теле (`metadata.user_id`), поэтому она отдаёт извлекатель.
        const identity = resolveSessionIdentity({
          headerValue: readAnthropicSessionHeader(req.headers),
          bodyText: rawBodyStr,
          bodyExtractor: extractSessionIdFromBody,
        })
        const idSource = toEngineIdSource(identity.source)
        const sessionId = identity.sessionId ?? 'anon-' + Date.now().toString(36)

        // ── Spark-роут (диагноз роутера 07.10: req_011C умирал здесь 404) ──
        // У CLI один baseURL: субагент с model=muse-spark-* приходит на /v1/messages,
        // а шлюз понимает только Responses. Дешёвая проверка по тексту (полный разбор
        // двухмегабайтных тел ради одного поля — см. комментарий ниже): нет spark —
        // обычный путь без изменений.
        const sparkModel = /"model"\s*:\s*"([^"]+)"/.exec(rawBodyStr)?.[1] ?? ''

        // ── ПАРКОВКА (слово фаундера 05.11.2026) ────────────────────────────────────
        // Модель, помеченная «пока не используем», отвечает НАЗВАННЫМ отказом, а не
        // ошибкой поставщика: человек и агент должны видеть «припаркована, причина,
        // с какого числа», а не искать дефект у нас. Флаг живёт в файле, а не в коде.
        const parked = parkedReason(sparkModel)
        if (parked) {
          return new Response(JSON.stringify({
            type: 'error',
            error: {
              type: 'permission_error',
              message:
                `Model parked: ${sparkModel} is not in use right now (${parked.reason}` +
                `${parked.since ? `, since ${parked.since}` : ''}).` +
                `${parked.why ? ` ${parked.why}` : ''}` +
                ` Это намеренно, а не сбой: снимите флаг в ~/.claude-local/parked-models.json.`,
            },
          }), { status: 503, headers: { 'content-type': 'application/json' } })
        }
        if (isSparkModel(sparkModel)) {
          let sparkBody: any
          try { sparkBody = JSON.parse(rawBodyStr) }
          catch { return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON body' } }), { status: 400, headers: { 'content-type': 'application/json' } }) }
          return serveSparkRequest(sparkBody, { sessionId, sourcePid, srcPort, signal: req.signal, orgHeader: req.headers.get('x-kiberos-go-org') }, ctx)
        }

        const isNativeCC = headers['user-agent']?.includes('claude-cli/') || !!headers['x-claude-code-agent-id']
        let forwardBody: string | ArrayBuffer = rawBody
        let forwardHeaders = headers
        if (!isNativeCC) {
          const enriched = enrichAnthropicRequest(rawBodyStr, headers, sessionId)
          forwardBody = enriched.body
          forwardHeaders = enriched.headers
        } else {
          // 🔴 REQUEST-VALIDITY REPAIR — must reach NATIVE Claude Code too.
          // Enrichment above is subscription-compat and is deliberately skipped for the
          // native CLI, which forwards its body untouched. But the effort/thinking clamp is
          // not compat: the API REJECTS `output_config.effort: xhigh` when thinking is
          // disabled, and the client composes exactly that pair for its server-side tool
          // calls — so every web search from a native agent at xhigh returned 400 while the
          // clamp sat on the branch those agents never take. It shipped "verified" because
          // the verifying curl had no `claude-cli/` user-agent and took the enriched path.
          // 🔴 РАЗБИРАТЬ ДВУХМЕГАБАЙТНОЕ ТЕЛО РАДИ ПРОВЕРКИ, КОТОРАЯ ПОЧТИ НИКОГДА НЕ
          // СРАБАТЫВАЕТ, — ЭТО ПАМЯТЬ НА КАЖДОМ ХОДУ. Замер 29.08.2026 по 200 самым
          // крупным настоящим телам родного Claude Code (в среднем 1.98 МБ, максимум
          // 3.3 МБ): ключ "effort" есть у ВСЕХ 200, а поправлять было нечего НИ В ОДНОМ
          // — ни одного значения xhigh/max и ни одного выключенного размышления. То есть
          // мы разбирали два мегабайта в объектное дерево, чтобы убедиться, что делать
          // нечего.
          //
          // Поправка возможна ТОЛЬКО в двух формах: усилие выше 'high' (см. EFFORT_ABOVE_HIGH
          // в движке) или явное {type:"disabled"} у модели, которая всегда размышляет
          // (с 23.09.2026, opus-5-5 / fable-5-1). Поэтому дешёвая проверка по тексту строго
          // эквивалентна: нет xhigh, нет max и нет "disabled" — разбирать нечего. Пробел и перенос строки допускаются на случай
          // чужого клиента, который печатает JSON с отступами.
          //
          // Повод: сосед из tixi-cold замерил у себя ~30 МБ пика на ход при потолке в
          // гигабайт (их профиль — единицы сессий с огромным контекстом). Это первая
          // работа, которую можно было убрать целиком, не потеряв поведения.
          try {
            if (EFFORT_ABOVE_HIGH_RE.test(rawBodyStr) || THINKING_DISABLED_RE.test(rawBodyStr)) {
              const parsed = JSON.parse(rawBodyStr) as Record<string, unknown>
              if (clampEffortIfThinkingDisabled(parsed)) forwardBody = JSON.stringify(parsed)
            }
          } catch {
            // Not JSON (or malformed) — forward untouched; this repair must never be able
            // to break a request it does not understand.
          }
        }

        captureBody(rawBody, headers, { sessionId, sourcePid, srcPort })

        const response = await ctx.proxyClient.handleRequest(forwardBody, forwardHeaders, {
          sessionId,
          sourcePid,
          idSource,
          // Признак кэш-лес берём из ОРИГИНАЛЬНЫХ headers: у чужого клиента enrich уже
          // вырезал `x-claude-max-cache` из forwardHeaders (subscription-compat.ts:359).
          cacheOptOut: cacheInjectionDisabled(headers),
          // Имя звонящего берётся ИЗ ИСХОДНЫХ заголовков: в forwardHeaders для
          // чужого клиента уже стоит наша подстановка claude-cli/…, и запись
          // оттуда назвала бы всех одинаково.
          clientUserAgent: headers['user-agent'] ?? null,
          // Тот же заголовок, по которому выше определяется «родной клиент».
          // Сторожу он нужен отдельно: субагенту адресовать «наберите команду»
          // некому, и отказ обязан назвать, кто за него это делает.
          agentId: headers['x-claude-code-agent-id'] ?? null,
          signal: req.signal,
          // Native Claude Code = interactive human (can see a 400 + re-send with
          // marker). Any other Anthropic-API consumer is programmatic → the
          // rewrite guard's interactive-only mode lets it through.
          interactive: isNativeCC,
        })
        if (response.ok && sparkModel) {
          const id = response.headers.get('anthropic-organization-id')
          const org = id ? ctx.proxyClient.orgSurface().orgs.find(o => o.orgId === id) : undefined
          recordRoute(sessionId, 'anthropic', sparkModel, org?.accountEmail, org?.orgName)
        }
        return response
      },
    },
  ]

  return {
    name: 'anthropic',
    routes,
    init(c) { ctx = c },
  }
}
