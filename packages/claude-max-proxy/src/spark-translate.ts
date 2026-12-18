/**
 * Spark-translate — Anthropic Messages ↔ OpenAI Responses translation layer
 * for the `spark-responses` proxy module (Muse Spark via opencode-go).
 *
 * Direction: our substrate speaks Anthropic Messages; the zen/go gateway
 * serves Muse Spark ONLY as Responses. This file is pure translation —
 * no network, no secrets, no config. The module does transport.
 *
 * MEASURED (live log 06.10.2026, POST zen/go/v1/responses → 200):
 *   output = [reasoning{encrypted_content ~3KB opaque, summary:[]},
 *             message{content:[{type:output_text, text}]}]
 *   of 208 output tokens 195 were reasoning. Consequences baked in below:
 *   - text is taken ONLY from message/output_text blocks;
 *   - encrypted reasoning is DROPPED (documented choice, see below);
 *   - max_output_tokens has a floor (50 + high effort → incomplete).
 *
 * WHY DROP (not echo-back): the agent is stateless per call — every request
 * carries full context, so cross-turn reasoning continuity buys nothing, while
 * each echoed opaque blob bills shared-ceiling input tokens on EVERY later
 * call of the turn (dozens of KB over a 35-call turn). effort=high on a fresh
 * call compensates. Revisit only with a spend measurement, not a hunch.
 */

export interface MessagesContentBlock {
  type: string
  text?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: unknown
}

export interface MessagesMessage {
  role: 'user' | 'assistant'
  content: string | MessagesContentBlock[]
}

export interface MessagesTool {
  name: string
  description?: string
  input_schema: Record<string, unknown>
}

export interface MessagesRequest {
  model: string
  system?: string | MessagesContentBlock[]
  messages: MessagesMessage[]
  tools?: MessagesTool[]
  tool_choice?: { type: 'auto' | 'any' | 'tool'; name?: string } | 'auto' | 'any'
  max_tokens?: number
  stream?: boolean
  metadata?: unknown
  /** Effort carriers read by the Codex door (`resolveCodexEffort`); ignored by the Spark path. */
  output_config?: { effort?: unknown; thinking?: unknown }
  thinking?: { type?: string; budget_tokens?: number }
  reasoning_effort?: unknown
  effort?: unknown
}

export interface ResponsesRequest {
  model: string
  instructions?: string
  input: unknown[]
  tools?: unknown[]
  tool_choice?: unknown
  max_output_tokens: number
  stream: boolean
  reasoning?: { effort: ReasoningEffort }
  /** Codex backend contract: stateless only (`store:false` is REQUIRED by chatgpt.com). */
  store?: boolean
  include?: string[]
  /** Routes the provider's prefix cache by conversation (Codex sends the session id here). */
  prompt_cache_key?: string
}

/** Floor for max_output_tokens — measured: 50 + high effort → incomplete. */
export const SPARK_MIN_OUTPUT_TOKENS = 512
export const SPARK_DEFAULT_OUTPUT_TOKENS = 4096

/** Only Responses-dialect models may pass — others bill other buckets
 *  and speak other dialects this translator does not implement.
 *
 *  `deepseek-v4.1-flash` added 07.10.2026 (founder asked tixi to try it for
 *  speed): verified LIVE against the zen/go gateway that it speaks the SAME
 *  Responses dialect this translator implements — function calls
 *  (`type:"function_call"`), streaming SSE, `reasoning.effort` and 1M context
 *  all confirmed by direct probes. The gate stays a CLOSED prefix list on
 *  purpose: a name that is not here is refused loudly, never forwarded to a
 *  bucket whose dialect we do not speak. */
export const RESPONSES_DIALECT_MODELS = ['muse-spark-', 'deepseek-v4.1-flash'] as const

export function isSparkModel(model: string): boolean {
  return RESPONSES_DIALECT_MODELS.some((m) =>
    m.endsWith('-') ? model.startsWith(m) : model === m)
}

function textOf(blocks: MessagesContentBlock[]): string {
  return blocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('')
}

/**
 * Anthropic image block → Responses input_image part.
 * Anthropic: {type:'image', source:{type:'base64'|'url', media_type?, data?, url?}}.
 * Responses: {type:'input_image', image_url: 'data:<mime>;base64,<data>'}.
 * A block that names neither is rejected LOUDLY — an image the translator
 * cannot carry must refuse, never vanish (the silent-drop this fixes
 * cost a live turn its schematic on 06.10.2026).
 */
export function translateImageBlock(b: MessagesContentBlock): { type: 'input_image'; image_url: string } {
  const src = (b as any).source ?? {}
  if (src.type === 'base64' && src.data) {
    // media_type is usually present; when absent, sniff magic bytes instead
    // of guessing jpeg (a png sent as jpeg decodes wrong server-side).
    // base64 prefixes: PNG 'iVBORw0KGgo', JPEG '/9j/', GIF 'R0lGOD', WEBP 'UklGR'.
    let mime = src.media_type as string | undefined
    if (!mime) {
      const head: string = src.data.slice(0, 12)
      mime = head.startsWith('iVBORw0KGgo') ? 'image/png'
        : head.startsWith('/9j/') ? 'image/jpeg'
        : head.startsWith('R0lGOD') ? 'image/gif'
        : head.startsWith('UklGR') ? 'image/webp'
        : undefined
    }
    if (!mime) {
      throw new Error('image block without media_type and unrecognised payload — refusing instead of guessing')
    }
    return { type: 'input_image', image_url: `data:${mime};base64,${src.data}` }
  }
  if ((src.type === 'url' && src.url) || (b as any).url) {
    return { type: 'input_image', image_url: src.url ?? (b as any).url }
  }
  throw new Error(`image block without base64/url payload (media_type=${src.media_type ?? '?'})`)
}

function blocksOf(content: string | MessagesContentBlock[]): MessagesContentBlock[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content
}

export interface ToResponsesResult {
  body: ResponsesRequest
  /** True when the requested max was raised to the floor. */
  bumpedMaxTokens: boolean
}

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface ToResponsesOptions {
  reasoningEffort?: ReasoningEffort
  /** Fields the caller's upstream contract adds on top (store, include, prompt_cache_key …); applied last. */
  extra?: Partial<ResponsesRequest>
}

export function translateToResponsesBody(
  req: MessagesRequest,
  opts?: ToResponsesOptions,
): ToResponsesResult {
  const systemBlocks = req.system === undefined ? [] : blocksOf(req.system)
  const instructions = textOf(systemBlocks) || undefined

  const input: unknown[] = []
  for (const m of req.messages) {
    const blocks = blocksOf(m.content)
    if (m.role === 'user') {
      const texts = blocks.filter(b => b.type === 'text')
      const results = blocks.filter(b => b.type === 'tool_result')
      const images = blocks.filter(b => b.type === 'image')
      if (texts.length || images.length) {
        input.push({
          type: 'message', role: 'user',
          content: [
            ...texts.map(b => ({ type: 'input_text', text: b.text ?? '' })),
            ...images.map(translateImageBlock),
          ],
        })
      }
      for (const r of results) {
        const c = r.content
        const output = typeof c === 'string' ? c
          : Array.isArray(c) ? c.filter((x: any) => x?.type === 'text').map((x: any) => x.text ?? '').join('')
          : JSON.stringify(c ?? '')
        input.push({
          type: 'function_call_output',
          call_id: r.tool_use_id,
          output,
        })
        // function_call_output carries STRING only — image parts ride a
        // separate user message right after, or the model never sees pixels.
        if (Array.isArray(c)) {
          const imgs = (c as any[]).filter((x: any) => x?.type === 'image')
          if (imgs.length) {
            input.push({
              type: 'message', role: 'user',
              content: imgs.map(translateImageBlock),
            })
          }
        }
      }
      if (!texts.length && !results.length && !images.length && blocks.length) {
        throw new Error(`unsupported user content block: ${blocks.map(b => b.type).join(',')}`)
      }
      const unhandledU = blocks.filter(b => b.type !== 'text' && b.type !== 'tool_result' && b.type !== 'image')
      if (unhandledU.length) {
        throw new Error(`unsupported user content block rides with text and would vanish: ${unhandledU.map(b => b.type).join(',')}`)
      }
    } else {
      const texts = blocks.filter(b => b.type === 'text')
      const uses = blocks.filter(b => b.type === 'tool_use')
      if (texts.length) {
        input.push({
          type: 'message', role: 'assistant',
          content: texts.map(b => ({ type: 'output_text', text: b.text ?? '' })),
        })
      }
      for (const u of uses) {
        input.push({
          type: 'function_call',
          call_id: u.id,
          name: u.name,
          arguments: JSON.stringify(u.input ?? {}),
        })
      }
      if (!texts.length && !uses.length && blocks.length) {
        throw new Error(`unsupported assistant content block: ${blocks.map(b => b.type).join(',')}`)
      }
      const unhandledA = blocks.filter(b => b.type !== 'text' && b.type !== 'tool_use')
      if (unhandledA.length) {
        throw new Error(`unsupported assistant content block rides with text and would vanish: ${unhandledA.map(b => b.type).join(',')}`)
      }
    }
  }

  const tools = (req.tools ?? []).map(t => ({
    type: 'function',
    name: t.name,
    description: t.description ?? '',
    parameters: t.input_schema,
  }))

  let tool_choice: unknown
  const tc = req.tool_choice
  if (tc !== undefined) {
    if (tc === 'auto' || (typeof tc === 'object' && tc.type === 'auto')) tool_choice = 'auto'
    else if (tc === 'any' || (typeof tc === 'object' && tc.type === 'any')) tool_choice = 'required'
    else if (typeof tc === 'object' && tc.type === 'tool' && tc.name) {
      tool_choice = { type: 'function', name: tc.name }
    } else {
      throw new Error(`unsupported tool_choice: ${JSON.stringify(tc).slice(0, 120)}`)
    }
  }

  const requested = req.max_tokens ?? SPARK_DEFAULT_OUTPUT_TOKENS
  const bumpedMaxTokens = requested < SPARK_MIN_OUTPUT_TOKENS
  const max_output_tokens = bumpedMaxTokens ? SPARK_MIN_OUTPUT_TOKENS : requested

  const body: ResponsesRequest = {
    model: req.model,
    input,
    max_output_tokens,
    stream: req.stream === true,
    // Our cognition lives substrate-side (vault-driven PLAN/EXECUTE/REFLECT) —
    // model-internal reasoning is set to minimum, measured 06.10: 322→57 output
    // tokens on the same answer. Raised only with a spend measurement, not a hunch.
    reasoning: { effort: opts?.reasoningEffort ?? 'minimal' },
  }
  if (instructions) body.instructions = instructions
  if (tools.length) body.tools = tools
  if (tool_choice !== undefined) body.tool_choice = tool_choice
  if (opts?.extra) Object.assign(body, opts.extra)
  return { body, bumpedMaxTokens }
}

// ─── Responses → Messages ────────────────────────────────────────────

export interface ResponsesOutputItem {
  type: string
  id?: string
  call_id?: string
  name?: string
  arguments?: string
  content?: { type: string; text?: string }[]
  status?: string
}

export interface ResponsesObject {
  id: string
  model: string
  status: string
  incomplete_details?: { reason?: string }
  output: ResponsesOutputItem[]
  /** Echo of the reasoning setting the backend actually applied (Codex returns it; the door logs it). */
  reasoning?: { effort?: string }
  usage?: {
    input_tokens: number
    output_tokens: number
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number }
    output_tokens_details?: { reasoning_tokens?: number }
  }
}

export interface MessagesResponse {
  id: string
  type: 'message'
  role: 'assistant'
  model: string
  content: (
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: unknown }
  )[]
  stop_reason: 'end_turn' | 'tool_use' | 'max_tokens'
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number }
}

/**
 * OpenAI usage counts `input_tokens` as the WHOLE input (cached tokens are a SUBSET of it), while Anthropic
 * counts `input_tokens` as the FRESH part and reports cache reads separately. Passing OpenAI's number straight
 * into Anthropic's field double-counts the cache: a consumer that adds input + cache_read sees roughly twice the
 * real input, and a "hit %" of cache_read/(input + cache_read) lands near 50% when the cache is warm (measured
 * 12.12.2026: an agent with 147 841 total / 144 640 cached showed 50% instead of 98%; its context budget was
 * computed against a doubled figure too). One conversion, both paths.
 */
export function toAnthropicUsage(u: {
  input_tokens?: number
  output_tokens?: number
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number }
} | undefined): { input_tokens: number; output_tokens: number; cached_tokens: number; fresh_input_tokens: number } {
  const total = typeof u?.input_tokens === 'number' && Number.isFinite(u.input_tokens) ? u.input_tokens : 0
  const rawCached = u?.input_tokens_details?.cached_tokens
  const cached = typeof rawCached === 'number' && Number.isFinite(rawCached) && rawCached > 0 ? Math.floor(rawCached) : 0
  const fresh = Math.max(0, total - cached)
  return { input_tokens: fresh, output_tokens: typeof u?.output_tokens === 'number' ? u.output_tokens : 0, cached_tokens: cached, fresh_input_tokens: fresh }
}

export function anthropicStopReason(res: { status?: string; incomplete_details?: { reason?: string }; output?: ResponsesOutputItem[] }): 'end_turn' | 'tool_use' | 'max_tokens' {
  const hasTool = (res.output ?? []).some(i => i.type === 'function_call')
  if (hasTool) return 'tool_use'
  if (res.status === 'incomplete' && res.incomplete_details?.reason === 'max_output_tokens') return 'max_tokens'
  if (res.status === 'incomplete') return 'max_tokens'
  return 'end_turn'
}

export interface FromResponsesResult {
  message: MessagesResponse
  /** Encrypted reasoning items seen and dropped (billable output, invisible answer). */
  droppedReasoning: number
  /** Кэш-чтение из input_tokens_details (замер tixi 06.10: 97% со второго вызова). */
  cachedTokens: number
}

export function translateFromResponsesObject(res: ResponsesObject): FromResponsesResult {
  const content: MessagesResponse['content'] = []
  let droppedReasoning = 0
  let sawFunctionCall = false
  for (const item of res.output ?? []) {
    if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if (part.type === 'output_text') {
          content.push({ type: 'text', text: part.text ?? '' })
        }
      }
    } else if (item.type === 'function_call') {
      sawFunctionCall = true
      let parsed: unknown
      try {
        parsed = JSON.parse(item.arguments ?? '{}')
      } catch {
        throw new Error(`function_call arguments not JSON (call_id=${item.call_id ?? '?'})`)
      }
      content.push({ type: 'tool_use', id: item.call_id ?? '', name: item.name ?? '', input: parsed })
    } else if (item.type === 'reasoning') {
      droppedReasoning++
    }
  }

  const stop_reason: MessagesResponse['stop_reason'] = anthropicStopReason(res)

  // Кэш-чтение — в нативное поле Anthropic, а не только в событие: потребитель
  // считает честно без знания диалекта шлюза. Нет деталей — ноль, а не null.
  const u = toAnthropicUsage(res.usage)
  const cachedTokens = u.cached_tokens

  return {
    message: {
      id: `msg_spark_${res.id}`,
      type: 'message',
      role: 'assistant',
      model: res.model,
      content,
      stop_reason,
      usage: {
        input_tokens: u.input_tokens,
        output_tokens: u.output_tokens,
        // 🔴 ВСЕГДА, ВКЛЮЧАЯ НОЛЬ (замер 23.10 по просьбе владельца tixi-cold). Прежнее правило
        // «нет кэша — нет поля» заставляло потребителя читать ОТСУТСТВИЕ как «провайдер кэш не
        // измеряет», и его прибор честно писал `[CACHE_UNMEASURED]`, пока кэш читался на 94%.
        // Ноль здесь — ИЗМЕРЕНИЕ, а не подставленное значение: эта ветка исполняется только
        // после ответа поставщика с usage, то есть «ни один токен префикса не прочитан» известно
        // точно. Разница «нечего кэшировать» и «кэш холодный» для потребителя одна и та же —
        // выгоды от кэша на этом вызове нет.
        cache_read_input_tokens: cachedTokens,
      },
    },
    droppedReasoning,
    cachedTokens,
  }
}

// ─── SSE: Responses stream → Anthropic SSE ───────────────────────────
// Responses events consumed: response.output_text.delta {item_id, delta},
// response.function_call_arguments.delta {item_id, delta},
// response.output_item.added {item:{type,id,name}},
// response.completed {response:{usage}}. Emitted: message_start,
// content_block_start/delta/stop, message_delta, message_stop.

export interface SparkSSEOpts {
  messageId: string
  model: string
  /**
   * Emit `event: <type>` lines before each `data:` line (the real Anthropic API does). Clients that ignore
   * event names (Claude Code, opencode) are unaffected; strict Anthropic-format adapters (pi-ai, used by dsh)
   * key on them — measured 12.12.2026: a dsh agent on a Codex-backed role saw "empty answer, 0 tokens" only
   * because the Codex door streamed bare `data:` lines.
   */
  eventNames?: boolean
  /** First actual message. Once delivered, HTTP status cannot change. */
  onStart?: () => void
  /**
   * Fired EXACTLY ONCE when the stream ends (usage arrives inside
   * response.completed; without it — zeros). The module turns this into
   * SPARK_COMPLETE: without the callback the ceiling metering is blind on
   * streamed traffic, which is nearly all of it.
   */
  onComplete?: (usage: { input_tokens: number; output_tokens: number; cached_tokens: number }, durationMs: number) => void
  /**
   * Fired EXACTLY ONCE INSTEAD of `onComplete` when the provider's stream carried a failure (`response.failed` /
   * `error` event) or ended with no event at all. The consumer gets a real Anthropic `error` event, never an empty
   * "completed" answer (12.12.2026: 371 of 30 401 Codex answers reached the harness as `end_turn` with 0/0/0 and were
   * read as EMPTY_RESPONSE, so the harness retried a refusal that retrying cannot cure, and the reason was never logged).
   */
  onFailure?: (failure: { code: string | null; message: string; type: string }, durationMs: number) => void
}

/** Anthropic error `type` for a provider failure code: what a client decides to retry on. */
export function sparkFailureType(code: string | null, message: string): string {
  if (code === 'tool_argument_loop') return 'invalid_request_error'
  const hay = `${code ?? ''} ${message}`.toLowerCase()
  if (/rate.?limit|too many requests|quota|usage_limit/.test(hay)) return 'rate_limit_error'
  if (/context.?length|too long|maximum context|input items|invalid_request|invalid_prompt/.test(hay)) return 'invalid_request_error'
  if (/overload|server_is_overloaded|capacity/.test(hay)) return 'overloaded_error'
  return 'api_error'
}

// Discovery takes identifiers, never file contents. A repeated identifier can
// run for minutes before output_item.done, so a tool timeout cannot help.
// Sample overlapping windows per item, independent of SSE/token boundaries.
// Do not apply this to tools accepting arbitrary code, binary or document data.
class DiscoveryLoop {
  private suffix = ''
  push(delta: string) {
    for (const ch of delta) {
      this.suffix += ch
      if (this.suffix.length < 640) continue
      const window = this.suffix.slice(-512)
      this.suffix = window
      if (!/^[a-zA-Z0-9_.-]+$/.test(window)) continue
      for (let period = 1; period <= 16; period++) {
        if (window.slice(period) === window.slice(0, -period)) return true
      }
    }
    return false
  }
}

export async function transformResponsesSSEToAnthropic(
  upstream: Response,
  opts: SparkSSEOpts,
): Promise<Response> {
  const reader = upstream.body?.getReader()
  if (!reader) throw new Error('upstream SSE body missing')

  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let buf = ''
  let blockIndex = -1
  // item_id → { index, kind: 'text' | 'tool', loop }
  const items = new Map<string, { index: number; kind: 'text' | 'tool'; loop?: DiscoveryLoop }>()
  let started = false
  let sawToolBlock = false
  let usage = { input_tokens: 0, output_tokens: 0, cached_tokens: 0 }
  let finalStop: 'end_turn' | 'tool_use' | 'max_tokens' | null = null
  let failure: { code: string | null; message: string } | null = null
  let sawAnyEvent = false
  const t0 = Date.now()

  // The HTTP consumer may disappear after headers. Without a terminal
  // callback codex_pending.py waits for a stream that no longer exists.
  let cancelled = false
  const out = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true
      try { opts.onFailure?.({code:'client_aborted',type:'api_error',message:'client aborted stream'}, Date.now() - t0) } catch { /* telemetry only */ }
      return reader.cancel().catch(() => {})
    },
    async start(controller) {
      // Anthropic SSE framing: bare `data:` lines, no `event:` prefix, no [DONE].
      const send = (obj: any) => {
        const framing = opts.eventNames && obj?.type ? `event: ${obj.type}\n` : ''
        controller.enqueue(encoder.encode(`${framing}data: ${JSON.stringify(obj)}\n\n`))
      }
      // 🔴 USAGE CAN ARRIVE WITH ANY EVENT, NOT ONLY `response.completed` — read it from EVERY one.
      // A gateway that emits it early (`response.created` / `in_progress`) lets `message_start` carry
      // the REAL input + cache counts, which is where Anthropic clients look for them. Ours reveals
      // it only at the END (measured 2026-10-14), so `message_delta` carries it — but reading every
      // event costs nothing and can never miss a late one.
      const captureUsage = (ev: any) => {
        const raw = ev?.response ?? ev
        const u = ev?.response?.usage ?? ev?.usage
        // A terminal event says HOW the turn ended; content-only events say nothing about it (leave finalStop null
        // and let the accumulated tool-block evidence decide).
        if (typeof raw?.status === 'string') {
          const hasFc = Array.isArray(raw?.output) && raw.output.some((i: any) => i?.type === 'function_call')
          finalStop = raw.status === 'incomplete' ? 'max_tokens' : (hasFc ? 'tool_use' : 'end_turn')
        }
        if (!u) return
        const converted = toAnthropicUsage(u)
        usage = { input_tokens: converted.input_tokens, output_tokens: converted.output_tokens, cached_tokens: converted.cached_tokens }
      }
      const ensureStart = () => {
        if (started) return
        started = true
        opts.onStart?.()
        send({
          type: 'message_start',
          message: {
            id: opts.messageId, type: 'message', role: 'assistant', model: opts.model, content: [], stop_reason: null,
            // Real counts when a gateway told us before the first content; zeros otherwise (output is
            // 0 at start and grows — its final value rides message_delta below).
            usage: {
              input_tokens: usage.input_tokens,
              output_tokens: 0,
              // Всегда, включая ноль: отсутствие поля потребитель читает как «кэш не измеряется»
              // (см. комментарий в небатчевой ветке). Здесь ноль означает «пока неизвестно, но
              // прочитано ноль» — финальный счёт приедет в `message_delta`.
              cache_read_input_tokens: usage.cached_tokens,
            },
          },
        })
      }
      const closeBlock = (index: number) => {
        send({ type: 'content_block_stop', index })
      }
      try {
        readLoop: for (;;) {
          const { done, value } = await reader.read()
          if (done || cancelled) break
          buf += decoder.decode(value, { stream: true })
          let idx: number
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const chunk = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            for (const line of chunk.split('\n')) {
              const payload = line.startsWith('data: ') ? line.slice(6) : line.startsWith('data:') ? line.slice(5) : null
              if (payload === null || payload === '[DONE]') continue
              let ev: any
              try { ev = JSON.parse(payload) } catch { continue }
              const t = ev.type as string
              sawAnyEvent = true
              captureUsage(ev)
              if (t === 'response.failed' || t === 'error') {
                const e = ev?.response?.error ?? ev?.error ?? ev
                failure = {
                  code: typeof e?.code === 'string' ? e.code : (typeof e?.type === 'string' ? e.type : null),
                  message: String(e?.message ?? ev?.message ?? `provider reported ${t}`).slice(0, 400),
                }
              }
              if (t === 'response.output_text.delta') {
                ensureStart()
                let st = items.get(ev.item_id)
                if (!st) {
                  blockIndex++
                  st = { index: blockIndex, kind: 'text' }
                  items.set(ev.item_id, st)
                  send({ type: 'content_block_start', index: st.index, content_block: { type: 'text', text: '' } })
                }
                send({ type: 'content_block_delta', index: st.index, delta: { type: 'text_delta', text: ev.delta ?? '' } })
              } else if (t === 'response.function_call_arguments.delta') {
                ensureStart()
                const st = items.get(ev.item_id)
                if (!st) continue // name arrives via output_item.added; unknown item → skip loudly below
                if (typeof ev.delta === 'string' && st.loop?.push(ev.delta)) {
                  failure = { code: 'tool_argument_loop', message: 'Repeated discovery identifier during argument generation. Tool not executed. Check adapter and command names before retrying.' }
                  void reader.cancel(failure.code).catch(() => {})
                  break readLoop
                }
                send({ type: 'content_block_delta', index: st.index, delta: { type: 'input_json_delta', partial_json: ev.delta ?? '' } })
              } else if (t === 'response.output_item.added') {
                ensureStart()
                const item = ev.item ?? {}
                if (item.type === 'function_call') {
                  blockIndex++
                  sawToolBlock = true
                  const st = { index: blockIndex, kind: 'tool' as const, loop: item.name === 'wire_lookaround' ? new DiscoveryLoop() : undefined }
                  items.set(item.id, st)
                  send({ type: 'content_block_start', index: st.index, content_block: { type: 'tool_use', id: item.call_id ?? item.id, name: item.name ?? '', input: {} } })
                }
              } else if (t === 'response.output_item.done') {
                const item = ev.item ?? {}
                const st = items.get(item.id)
                if (st) {
                  closeBlock(st.index)
                  items.delete(item.id)
                }
              }
              // (usage — including the final `response.completed` — is captured generically above)
            }
          }
        }
      } catch {
        failure ??= { code: 'stream_read_error', message: 'Provider stream interrupted' }
      } finally {
        if (cancelled) return
        // A stop on incomplete input can dispatch a partial tool call downstream.
        if (!failure && [...items.values()].some(st => st.kind === 'tool'))
          failure = { code: 'unfinished_tool', message: 'Provider stream ended before tool completion' }
        if (!failure) for (const st of items.values()) closeBlock(st.index)
        items.clear()
        if (!failure && !sawAnyEvent) failure = { code: 'empty_stream', message: 'provider stream ended without any event' }
        if (failure) {
          const type = sparkFailureType(failure.code, failure.message)
          send({ type: 'error', error: { type, message: failure.message } })
          try { opts.onFailure?.({ ...failure, type }, Date.now() - t0) } catch { /* logging must not break the stream tail */ }
          controller.close()
          return
        }
        send({
          type: 'message_delta',
          delta: { stop_reason: finalStop ?? (sawToolBlock ? 'tool_use' : 'end_turn'), stop_sequence: null },
          // 🔴 THE FINAL COUNT CARRIES input + CACHE, not only output. Our gateway reveals usage only at
          // `response.completed` — AFTER `message_start` must already have gone out — so `message_start`
          // cannot carry the cache count, and THIS event is the only place it can reach a consumer that
          // reads the stream. Measured 2026-10-14: the true cache (99.9%) lived in SPARK_COMPLETE while
          // every Anthropic event said 0, so a downstream detector read each warm turn as a cold cache.
          // The cache field is omitted when 0, mirroring the non-streaming branch's convention.
          usage: {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            // Всегда, включая ноль — причина та же: отсутствие поля читают как «не измеряется».
            cache_read_input_tokens: usage.cached_tokens,
          },
        })
        send({ type: 'message_stop' })
        try { opts.onComplete?.(usage, Date.now() - t0) } catch { /* metering must not break the stream tail */ }
        controller.close()
      }
    },
  })

  return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** Buffered non-streaming assembly: parse upstream JSON → Messages Response. */
export async function bufferResponsesToMessages(upstream: Response): Promise<FromResponsesResult> {
  const text = await upstream.text()
  let parsed: ResponsesObject
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`upstream JSON unparseable: ${text.slice(0, 200)}`)
  }
  if ((parsed as any).error) {
    const e = (parsed as any).error
    throw new Error(`upstream error: ${e.message ?? JSON.stringify(e).slice(0, 200)}`)
  }
  return translateFromResponsesObject(parsed)
}

// ─── Error + models surface ──────────────────────────────────────────

export function sparkErrorResponse(status: number, message: string, type = 'api_error'): Response {
  return new Response(
    JSON.stringify({ type: 'error', error: { type, message } }),
    { status, headers: { 'content-type': 'application/json' } },
  )
}

export function sparkCorsPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type, authorization, x-opencode-session, anthropic-version',
    },
  })
}

export function handleSparkModelsRequest(version: string): Response {
  return new Response(
    JSON.stringify({
      object: 'list',
      data: [
        { id: 'muse-spark-1.3-contributor', object: 'model', owned_by: 'opencode-go' },
        { id: 'muse-spark-1.2-contributor', object: 'model', owned_by: 'opencode-go' },
        { id: 'deepseek-v4.1-flash', object: 'model', owned_by: 'opencode-go' },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json', 'x-proxy': version } },
  )
}
