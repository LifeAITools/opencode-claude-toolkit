/**
 * Tests: spark-translate.ts — Anthropic Messages ↔ Responses translation.
 *
 * Coverage:
 *   1. Request translation: system, messages, tools, tool_choice, model gate, max floor
 *   2. LIVE FIXTURE 06.10.2026 (test/fixtures/spark-0610-response.json): the exact
 *      gateway answer — text taken from message/output_text, reasoning dropped+counted
 *   3. SSE transform: Responses stream → Anthropic SSE (text + tool_call + stop)
 *   4. Buffered assembly, error shape, models endpoint
 *
 * THE FIXTURE TEST IS THE GATE: it parses what the gateway REALLY returned,
 * not what we imagine. If the gateway changes shape, this test — not prod — breaks.
 */

import { describe, test, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  translateToResponsesBody,
  translateFromResponsesObject,
  transformResponsesSSEToAnthropic,
  bufferResponsesToMessages,
  sparkErrorResponse,
  handleSparkModelsRequest,
  isSparkModel,
  SPARK_MIN_OUTPUT_TOKENS,
  type MessagesRequest,
} from '../src/spark-translate.js'

// ─── Request translation ─────────────────────────────────────────────

describe('translateToResponsesBody', () => {
  test('system + user text → instructions + input', () => {
    const req: MessagesRequest = {
      model: 'muse-spark-1.3-contributor',
      system: 'You are helpful.',
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 1024,
    }
    const { body, bumpedMaxTokens } = translateToResponsesBody(req)
    expect(body.model).toBe('muse-spark-1.3-contributor')
    expect(body.instructions).toBe('You are helpful.')
    expect(body.input).toHaveLength(1)
    expect(body.input[0]).toMatchObject({ type: 'message', role: 'user' })
    expect(body.max_output_tokens).toBe(1024)
    expect(body.stream).toBe(false)
    expect(bumpedMaxTokens).toBe(false)
  })

  test('max_tokens below floor is raised (measured: 50+high effort → incomplete)', () => {
    const { body, bumpedMaxTokens } = translateToResponsesBody({
      model: 'muse-spark-1.3-contributor',
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 50,
    })
    expect(body.max_output_tokens).toBe(SPARK_MIN_OUTPUT_TOKENS)
    expect(bumpedMaxTokens).toBe(true)
  })

  test('tool_use + tool_result round-trip to function items', () => {
    const { body } = translateToResponsesBody({
      model: 'muse-spark-1.3-contributor',
      messages: [
        { role: 'user', content: 'Get weather' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking.' },
            { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'sunny' }],
        },
      ],
      tools: [{ name: 'get_weather', description: 'Weather', input_schema: { type: 'object' } }],
      tool_choice: { type: 'auto' },
      max_tokens: 1024,
    })
    const items = body.input as any[]
    // order: user text, assistant text, function_call, function_call_output
    expect(items[1]).toMatchObject({ type: 'message', role: 'assistant' })
    expect(items[2]).toMatchObject({ type: 'function_call', call_id: 'toolu_1', name: 'get_weather' })
    expect(JSON.parse(items[2].arguments)).toMatchObject({ city: 'Paris' })
    expect(items[3]).toMatchObject({ type: 'function_call_output', call_id: 'toolu_1', output: 'sunny' })
    expect(body.tools).toMatchObject([{ type: 'function', name: 'get_weather' }])
    expect(body.tool_choice).toBe('auto')
  })

  test('tool_choice any → required; named → function', () => {
    const base: MessagesRequest = { model: 'muse-spark-1.3-contributor', messages: [{ role: 'user', content: 'x' }], max_tokens: 1024 }
    expect(translateToResponsesBody({ ...base, tool_choice: { type: 'any' } }).body.tool_choice).toBe('required')
    expect(translateToResponsesBody({ ...base, tool_choice: { type: 'tool', name: 't' } }).body.tool_choice)
      .toMatchObject({ type: 'function', name: 't' })
  })

  test('reasoning effort defaults to minimal, override respected', () => {
    const base: MessagesRequest = { model: 'muse-spark-1.3-contributor', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 1024 }
    expect(translateToResponsesBody(base).body.reasoning).toMatchObject({ effort: 'minimal' })
    expect(translateToResponsesBody(base, { reasoningEffort: 'low' }).body.reasoning).toMatchObject({ effort: 'low' })
  })

  test('image blocks ride as input_image (base64 and url), never dropped', () => {
    const { body } = translateToResponsesBody({
      model: 'muse-spark-1.3-contributor',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'What is here?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAA' } } as any,
        ],
      }],
      max_tokens: 1024,
    })
    const parts = (body.input[0] as any).content
    expect(parts).toHaveLength(2)
    expect(parts[1]).toMatchObject({ type: 'input_image', image_url: 'data:image/jpeg;base64,AAA' })
  })

  test('mime sniffed from payload when media_type absent; unknown refused', () => {
    const { body } = translateToResponsesBody({
      model: 'muse-spark-1.3-contributor',
      messages: [{
        role: 'user',
        content: [
          // 'iVBORw0KGgo' = PNG magic in base64
          { type: 'image', source: { type: 'base64', data: 'iVBORw0KGgoAAAANSUhEUg' } } as any,
        ],
      }],
      max_tokens: 1024,
    })
    expect((body.input[0] as any).content[0].image_url.startsWith('data:image/png;base64,')).toBe(true)
    expect(() => translateToResponsesBody({
      model: 'muse-spark-1.3-contributor',
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'AAAAAAAAAAAA' } } as any] }],
      max_tokens: 1024,
    })).toThrow(/unrecognised payload/)
  })

  test('image inside tool_result rides a separate message (output is string-only)', () => {
    const { body } = translateToResponsesBody({
      model: 'muse-spark-1.3-contributor',
      messages: [{
        role: 'user',
        content: [{
          type: 'tool_result', tool_use_id: 'toolu_9',
          content: [
            { type: 'text', text: 'rendered 900x500' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBB' } },
          ],
        } as any],
      }],
      max_tokens: 1024,
    })
    const items = body.input as any[]
    expect(items[0]).toMatchObject({ type: 'function_call_output', call_id: 'toolu_9', output: 'rendered 900x500' })
    expect(items[1]).toMatchObject({ type: 'message', role: 'user' })
    expect(items[1].content[0]).toMatchObject({ type: 'input_image', image_url: 'data:image/png;base64,BBB' })
  })

  test('unknown block riding with text refuses loudly instead of vanishing', () => {
    expect(() => translateToResponsesBody({
      model: 'muse-spark-1.3-contributor',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'document', source: {} } as any] }],
      max_tokens: 1024,
    })).toThrow(/would vanish/)
    expect(() => translateToResponsesBody({
      model: 'muse-spark-1.3-contributor',
      messages: [{ role: 'user', content: [{ type: 'image' } as any] }],
      max_tokens: 1024,
    })).toThrow(/without base64\/url payload/)
  })

  test('model gate: spark passes, everything else fails', () => {
    expect(isSparkModel('muse-spark-1.3-contributor')).toBe(true)
    expect(isSparkModel('muse-spark-1.2')).toBe(true)
    expect(isSparkModel('claude-sonnet-4-6')).toBe(false)
    expect(isSparkModel('gpt-5')).toBe(false)
  })

  test('model gate: deepseek-v4.1-flash passes (verified Responses dialect 07.10), siblings do not', () => {
    expect(isSparkModel('deepseek-v4.1-flash')).toBe(true)
    // Не проверены живьём этот же дверью — ворота обязаны отказать, а не счесть чужой бакет.
    expect(isSparkModel('deepseek-v4-flash')).toBe(false)
    expect(isSparkModel('deepseek-v4-pro')).toBe(false)
    // Ровно тот промах, ради которого ворота существуют: датированный снимок мимо плана.
    expect(isSparkModel('deepseek-v4-pro-0813')).toBe(false)
    expect(isSparkModel('deepseek-v4.1-flash-turbo')).toBe(false)
  })
})

// ─── Live fixture 06.10.2026 ─────────────────────────────────────────

describe('live fixture spark-0610-response.json', () => {
  const fixture = JSON.parse(
    readFileSync(join(import.meta.dir, 'fixtures', 'spark-0610-response.json'), 'utf8'),
  )

  test('text comes from message/output_text, reasoning is dropped and COUNTED', () => {
    const { message, droppedReasoning } = translateFromResponsesObject(fixture)
    expect(droppedReasoning).toBe(1)
    expect(message.content).toHaveLength(1)
    expect(message.content[0]).toMatchObject({ type: 'text', text: 'Париж' })
    // The opaque blob must not leak into the answer in ANY form.
    expect(JSON.stringify(message)).not.toContain('Q-PaDgEn5BpffO0SGX0IOqyr')
    expect(message.stop_reason).toBe('end_turn')
    expect(message.usage).toMatchObject({ input_tokens: 16, output_tokens: 208 })
    expect(message.model).toBe('muse-spark-1.3-contributor')
  })

  test('buffered assembly parses the same object', async () => {
    const upstream = new Response(JSON.stringify(fixture), { status: 200 })
    const { message, droppedReasoning } = await bufferResponsesToMessages(upstream)
    expect(droppedReasoning).toBe(1)
    expect(message.content[0]).toMatchObject({ type: 'text', text: 'Париж' })
  })

  test('function_call item becomes tool_use; incomplete/max → max_tokens', () => {
    const { message } = translateFromResponsesObject({
      id: 'resp_x', model: 'muse-spark-1.3-contributor', status: 'completed',
      output: [{ type: 'function_call', call_id: 'call_9', name: 'get_weather', arguments: '{"city":"Paris"}' }],
      usage: { input_tokens: 100, output_tokens: 50 },
    })
    expect(message.stop_reason).toBe('tool_use')
    expect(message.content[0]).toMatchObject({ type: 'tool_use', id: 'call_9', name: 'get_weather', input: { city: 'Paris' } })

    const cut = translateFromResponsesObject({
      id: 'resp_y', model: 'muse-spark-1.3-contributor', status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [], usage: { input_tokens: 10, output_tokens: 50 },
    })
    expect(cut.message.stop_reason).toBe('max_tokens')
  })
})

// ─── SSE transform ───────────────────────────────────────────────────

function makeResponsesSSE(events: unknown[]): Response {
  const encoder = new TextEncoder()
  const lines = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')
  return new Response(
    new ReadableStream({
      start(c) { c.enqueue(encoder.encode(lines)); c.close() },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

async function collectAnthropicEvents(response: Response): Promise<any[]> {
  const text = await response.text()
  const out: any[] = []
  for (const line of text.split('\n')) {
    if (line.startsWith('data: ')) {
      try { out.push(JSON.parse(line.slice(6))) } catch { /* skip */ }
    }
  }
  return out
}

describe('transformResponsesSSEToAnthropic', () => {
  // 12.12.2026: отказ поставщика внутри потока (response.failed / error) и пустой поток раньше превращались в HTTP 200
  // с end_turn и usage 0/0/0 — клиент читал это как EMPTY_RESPONSE и повторял отказ, который повтором не лечится.
  describe('отказ поставщика внутри потока', () => {
    const run = async (evs: any[]) => {
      const failures: any[] = []; const completes: any[] = []
      const out = await transformResponsesSSEToAnthropic(makeResponsesSSE(evs), {
        messageId: 'm', model: 'x', eventNames: true,
        onFailure: (f) => failures.push(f), onComplete: (u) => completes.push(u),
      })
      return { events: await collectAnthropicEvents(out), failures, completes }
    }
    test('response.failed → событие error с причиной поставщика, без end_turn, onComplete не вызван', async () => {
      const { events, failures, completes } = await run([
        { type: 'response.created', response: {} },
        { type: 'response.failed', response: { status: 'failed', error: { code: 'context_length_exceeded', message: 'input too long' } } },
      ])
      const err = events.find(e => e.type === 'error')
      expect(err.error.type).toBe('invalid_request_error')
      expect(err.error.message).toBe('input too long')
      expect(events.some(e => e.type === 'message_stop')).toBe(false)
      expect(failures).toHaveLength(1)
      expect(failures[0]).toMatchObject({ code: 'context_length_exceeded', type: 'invalid_request_error' })
      expect(completes).toHaveLength(0)
    })
    test('error с rate_limit → тип rate_limit_error (его клиент повторяет)', async () => {
      const { events } = await run([{ type: 'error', code: 'rate_limit_exceeded', message: 'slow down' }])
      expect(events.find(e => e.type === 'error').error.type).toBe('rate_limit_error')
    })
    test('пустой поток → error empty_stream, а не пустой «завершённый» ответ', async () => {
      const { events, failures } = await run([])
      expect(events.find(e => e.type === 'error').error.type).toBe('api_error')
      expect(failures[0].code).toBe('empty_stream')
      expect(events.some(e => e.type === 'message_delta')).toBe(false)
    })
    test('обычный ответ не задет: end_turn, onComplete один раз, onFailure не вызван', async () => {
      const { events, failures, completes } = await run([
        { type: 'response.output_text.delta', item_id: 'i', delta: 'ok' },
        { type: 'response.output_item.done', item: { id: 'i', type: 'message' } },
        { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 2 } } },
      ])
      expect(failures).toHaveLength(0); expect(completes).toHaveLength(1)
      expect(events.some(e => e.type === 'error')).toBe(false)
      expect(events.find(e => e.type === 'message_delta').delta.stop_reason).toBe('end_turn')
    })
  })

  test('text deltas + completion usage arrive as Anthropic events', async () => {
    const upstream = makeResponsesSSE([
      { type: 'response.output_text.delta', item_id: 'it_1', delta: 'Па' },
      { type: 'response.output_text.delta', item_id: 'it_1', delta: 'риж' },
      { type: 'response.output_item.done', item: { id: 'it_1', type: 'message' } },
      { type: 'response.completed', response: { usage: { input_tokens: 16, output_tokens: 334 } } },
    ])
    const events = await collectAnthropicEvents(
      await transformResponsesSSEToAnthropic(upstream, { messageId: 'msg_test', model: 'muse-spark-1.3-contributor' }),
    )
    const kinds = events.map(e => e.type)
    expect(kinds[0]).toBe('message_start')
    expect(kinds).toContain('content_block_start')
    const deltas = events.filter(e => e.type === 'content_block_delta')
    expect(deltas.map(d => d.delta.text).join('')).toBe('Париж')
    expect(kinds).toContain('content_block_stop')
    const tail = events[kinds.lastIndexOf('message_delta')]
    expect(tail.delta.stop_reason).toBe('end_turn')
    expect(tail.usage.output_tokens).toBe(334)
    expect(kinds[kinds.length - 1]).toBe('message_stop')
    // No Responses framing leaks to the consumer.
    expect(JSON.stringify(events)).not.toContain('response.output_text.delta')
  })

  test('onComplete fires once with stream usage (ceiling metering sees streams)', async () => {
    const upstream = makeResponsesSSE([
      { type: 'response.output_text.delta', item_id: 'it_1', delta: 'Париж' },
      { type: 'response.output_item.done', item: { id: 'it_1', type: 'message' } },
      { type: 'response.completed', response: { usage: { input_tokens: 16, output_tokens: 334 } } },
    ])
    const calls: any[] = []
    const out = await transformResponsesSSEToAnthropic(upstream, {
      messageId: 'msg_test', model: 'muse-spark-1.3-contributor',
      onComplete: (usage, durationMs) => calls.push({ usage, durationMs }),
    })
    await out.text() // drain the stream — onComplete fires at its end
    expect(calls).toHaveLength(1)
    expect(calls[0].usage).toMatchObject({ input_tokens: 16, output_tokens: 334 })
    expect(calls[0].durationMs).toBeGreaterThanOrEqual(0)
  })

  test('function call deltas assemble a tool_use block with tool_use stop', async () => {
    const upstream = makeResponsesSSE([
      { type: 'response.output_item.added', item: { id: 'it_2', type: 'function_call', name: 'get_weather', call_id: 'call_9' } },
      { type: 'response.function_call_arguments.delta', item_id: 'it_2', delta: '{"city":' },
      { type: 'response.function_call_arguments.delta', item_id: 'it_2', delta: '"Paris"}' },
      { type: 'response.output_item.done', item: { id: 'it_2', type: 'function_call' } },
      { type: 'response.completed', response: { usage: { input_tokens: 100, output_tokens: 60 } } },
    ])
    const events = await collectAnthropicEvents(
      await transformResponsesSSEToAnthropic(upstream, { messageId: 'msg_test', model: 'muse-spark-1.3-contributor' }),
    )
    const start = events.find(e => e.type === 'content_block_start')
    expect(start.content_block).toMatchObject({ type: 'tool_use', name: 'get_weather' })
    const partials = events.filter(e => e.type === 'content_block_delta').map(d => d.delta.partial_json).join('')
    expect(JSON.parse(partials)).toMatchObject({ city: 'Paris' })
    const tail = events.find(e => e.type === 'message_delta')
    expect(tail.delta.stop_reason).toBe('tool_use')
  })

  test('🔴 the cache count REACHES the stream — message_delta carries cache_read_input_tokens', async () => {
    // The whole point of the fix (2026-10-14): the gateway reveals usage only at response.completed,
    // so message_start — already sent by then — cannot carry the cache count, and message_delta must.
    const upstream = makeResponsesSSE([
      { type: 'response.output_text.delta', item_id: 'it_1', delta: 'ok' },
      { type: 'response.output_item.done', item: { id: 'it_1', type: 'message' } },
      { type: 'response.completed', response: { usage: { input_tokens: 2616, output_tokens: 100, input_tokens_details: { cached_tokens: 2531 } } } },
    ])
    const events = await collectAnthropicEvents(
      await transformResponsesSSEToAnthropic(upstream, { messageId: 'msg_test', model: 'muse-spark-1.3-contributor' }),
    )
    const tail = events[events.map(e => e.type).lastIndexOf('message_delta')]
    expect(tail.usage.cache_read_input_tokens).toBe(2531)
    // Anthropic semantics: input_tokens is the FRESH part; cache reads are reported apart (OpenAI counts them inside input).
    expect(tail.usage.input_tokens).toBe(85)
    expect(tail.usage.output_tokens).toBe(100)
  })

  // 🔴 ПЕРЕПИСАНО 23.10: прежнее ожидание («холодный поток НЕ несёт поля») кодировало дефект.
  // Потребитель (tixi-cold) читал отсутствие как «провайдер кэш не измеряет» и писал
  // [CACHE_UNMEASURED], пока кэш читался на 94%. Ноль — измерение: ветка исполняется только
  // после ответа поставщика с usage, то есть «прочитано ноль» известно точно.
  test('a COLD stream carries cache_read_input_tokens = 0 — отсутствие поля читается как «не измеряется»', async () => {
    const upstream = makeResponsesSSE([
      { type: 'response.output_text.delta', item_id: 'it_1', delta: 'ok' },
      { type: 'response.output_item.done', item: { id: 'it_1', type: 'message' } },
      { type: 'response.completed', response: { usage: { input_tokens: 100, output_tokens: 50 } } },
    ])
    const events = await collectAnthropicEvents(
      await transformResponsesSSEToAnthropic(upstream, { messageId: 'msg_test', model: 'muse-spark-1.3-contributor' }),
    )
    const tail = events[events.map(e => e.type).lastIndexOf('message_delta')]
    expect(tail.usage.cache_read_input_tokens).toBe(0)
    expect('cache_read_input_tokens' in tail.usage).toBe(true)
    expect(tail.usage.output_tokens).toBe(50)
  })

  test('usage that arrives BEFORE the first content lands in message_start too (early-usage gateways)', async () => {
    const upstream = makeResponsesSSE([
      { type: 'response.created', response: { usage: { input_tokens: 2616, output_tokens: 0, input_tokens_details: { cached_tokens: 2531 } } } },
      { type: 'response.output_text.delta', item_id: 'it_1', delta: 'ok' },
      { type: 'response.output_item.done', item: { id: 'it_1', type: 'message' } },
      { type: 'response.completed', response: { usage: { input_tokens: 2616, output_tokens: 100, input_tokens_details: { cached_tokens: 2531 } } } },
    ])
    const events = await collectAnthropicEvents(
      await transformResponsesSSEToAnthropic(upstream, { messageId: 'msg_test', model: 'muse-spark-1.3-contributor' }),
    )
    const start = events.find(e => e.type === 'message_start')
    expect(start.message.usage.cache_read_input_tokens).toBe(2531)
    expect(start.message.usage.input_tokens).toBe(85)
  })
})

// ─── Error + models ──────────────────────────────────────────────────

describe('sparkErrorResponse + models', () => {
  test('error shape is Anthropic, status preserved', async () => {
    const r = sparkErrorResponse(429, 'slow down', 'rate_limit_error')
    expect(r.status).toBe(429)
    expect(await r.json()).toMatchObject({ type: 'error', error: { message: 'slow down' } })
  })

  test('models list names the verified models', async () => {
    const r = handleSparkModelsRequest('test-version')
    const body = await r.json()
    const ids = body.data.map((m: any) => m.id)
    expect(ids).toContain('muse-spark-1.3-contributor')
    expect(ids).toContain('deepseek-v4.1-flash')
  })
})

describe('самописец исходящего тела', () => {
  test('тело как есть, ключ в заголовках — только длиной', async () => {
    const { mkdtempSync, readdirSync, readFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    // NB: body-capture читает env при первом импорте — до этого файла его
    // не импортирует никто, поэтому каталог подменяется здесь.
    const dir = mkdtempSync(join(tmpdir(), 'oc-spark-cap-'))
    process.env.CLAUDE_MAX_PROXY_CAPTURE_DIR = dir
    try {
      const bc = await import('../src/body-capture.js')
      const { translateToResponsesBody } = await import('../src/spark-translate.js')
      const { body } = translateToResponsesBody({
        model: 'muse-spark-1.3-contributor',
        messages: [{ role: 'user', content: 'hi' }],
      })
      bc.captureBody(Buffer.from(JSON.stringify(body)), { authorization: 'Bearer SECRETKEY123', 'content-type': 'application/json' }, { sessionId: 'spark-test', sourcePid: null, srcPort: null })
      await new Promise((r) => setTimeout(r, 100))
      const files = readdirSync(dir)
      const dump = files.find((f) => f.endsWith('.json') && !f.endsWith('.meta.json'))!
      expect(dump).toBeTruthy()
      expect(JSON.parse(readFileSync(join(dir, dump), 'utf-8'))).toMatchObject({ model: 'muse-spark-1.3-contributor' })
      const meta = JSON.parse(readFileSync(join(dir, dump.replace('.json', '.meta.json')), 'utf-8'))
      expect(meta.headers.authorization).toBe('<redacted:19b>')
      expect(meta.headers['content-type']).toBe('application/json')
    } finally {
      delete process.env.CLAUDE_MAX_PROXY_CAPTURE_DIR
    }
  })
})

describe('кэш-чтение из деталей usage', () => {
  test('cached_tokens едет в нативное поле и в итог; без деталей — ноль', async () => {
    const { translateFromResponsesObject } = await import('../src/spark-translate.js')
    const withCache = translateFromResponsesObject({
      id: 'r1', model: 'm', status: 'completed',
      usage: { input_tokens: 2616, output_tokens: 100, input_tokens_details: { cached_tokens: 2531 } },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }],
    } as any)
    expect(withCache.cachedTokens).toBe(2531)
    expect(withCache.message.usage.cache_read_input_tokens).toBe(2531)
    const cold = translateFromResponsesObject({
      id: 'r2', model: 'm', status: 'completed',
      usage: { input_tokens: 100, output_tokens: 50 },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }],
    } as any)
    expect(cold.cachedTokens).toBe(0)
    // Переписано 23.10 (см. соседний тест): ноль обязан доехать — иначе потребитель не отличит
    // «кэш не прочитан» от «провайдер не измеряет».
    expect(cold.message.usage.cache_read_input_tokens).toBe(0)
  })

  test('стрим: usage из completed с деталями доезжает до onComplete', async () => {
    const { transformResponsesSSEToAnthropic } = await import('../src/spark-translate.js')
    const sse = 'data: {"type":"response.output_text.delta","item_id":"i1","delta":"hi"}\n\n'
      + 'data: {"type":"response.completed","response":{"usage":{"input_tokens":2616,"output_tokens":100,"input_tokens_details":{"cached_tokens":2531}}}}\n\n'
    const upstream = new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
    let seen: any = null
    const out = await transformResponsesSSEToAnthropic(upstream, {
      messageId: 'm1', model: 'm',
      onComplete: (u) => { seen = u },
    })
    await out.text()
    expect(seen).toMatchObject({ input_tokens: 85, output_tokens: 100, cached_tokens: 2531 })
  })
})

describe('общее ядро двери (оба маршрута)', () => {
  test('serveSparkRequest везёт перевод туда-обратно на мокнутом шлюзе', async () => {
    const mod = await import('../src/modules/spark-responses.js')
    const fx = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/spark-0610-response.json'), 'utf-8'))
    const realFetch = globalThis.fetch
    ;(globalThis as any).fetch = async () => new Response(JSON.stringify(fx), { status: 200 }) as any
    // Модульный ctx для serveSparkRequest: ключ и конфиг напрямую.
    const prevKey = process.env.SPARK_API_KEY
    process.env.SPARK_API_KEY = 'K'
    try {
    const res = await mod.serveSparkRequest(
      { model: 'muse-spark-1.3-contributor', messages: [{ role: 'user', content: 'Hi' }] } as any,
      { sessionId: 'ses_route', sourcePid: null, srcPort: null, signal: null },
      {
        config: { sparkApiKey: 'K', sparkUpstreamUrl: 'https://x.test', sparkUserAgent: 't', sparkReasoningEffort: 'minimal' },
        emit: () => {},
      },
    )
      expect(res.status).toBe(200)
      const msg = await res.json() as any
      expect(msg.role).toBe('assistant')
      expect(msg.content[0].type).toBe('text')
    } finally {
      ;(globalThis as any).fetch = realFetch
      if (prevKey == null) delete process.env.SPARK_API_KEY
    }
  })

  test('чужую модель ядро не везёт — 400, а не чужой счёт', async () => {
    const mod = await import('../src/modules/spark-responses.js')
    const res = await mod.serveSparkRequest(
      { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'Hi' }] } as any,
      { sessionId: 's', sourcePid: null, srcPort: null, signal: null },
      {
        config: { sparkApiKey: 'K', sparkUpstreamUrl: 'https://x.test', sparkUserAgent: 't', sparkReasoningEffort: 'minimal' },
        emit: () => {},
      },
    )
    expect(res.status).toBe(400)
  })
})

// ─── Шов реестра: орг+пропуск+дверь вместо застывших SPARK_* (случай 19.10, tixi-cold) ───

describe('resolveSparkTarget — реестр вместо застывших SPARK_*', () => {
  async function registryFixture() {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'oc-spark-reg-'))
    const reg = join(dir, 'go-orgs.yaml')
    const toks = join(dir, '.go-tokens.json')
    writeFileSync(reg, [
      'active: console-dead',
      'orgs:',
      '  - name: console-dead',
      '    workspace: org_DEAD',
      '    synqtask_org_uid: uid-dead',
      '    auth: console',
      '    base_url: https://opencode.ai/inference/go/openai/v1',
      '  - name: console-live',
      '    workspace: org_LIVE',
      '    synqtask_org_uid: uid-live',
      '    auth: console',
      '    base_url: https://opencode.ai/inference/go/openai/v1',
    ].join('\n'))
    writeFileSync(toks, JSON.stringify({ orgs: {
      'console-dead': { access_token: 'TOK_DEAD', expiry_ms: Date.now() + 3_600_000 },
      'console-live': { access_token: 'TOK_LIVE', expiry_ms: Date.now() + 3_600_000 },
    } }))
    return { reg, toks }
  }

  test('орг из ЗАГОЛОВКА, пропуск из файла, дверь из org.base_url (не константа)', async () => {
    const mod = await import('../src/modules/spark-responses.js')
    const { reg, toks } = await registryFixture()
    const cfg = {
      sparkApiKey: null, sparkUpstreamUrl: 'https://zen.example', sparkUserAgent: 'ua',
      sparkReasoningEffort: 'minimal' as const, sparkOrgId: null,
      goRegistryPath: reg, goTokensPath: toks,
    }
    const t = mod.resolveSparkTarget({ config: cfg, emit: () => {} }, 'uid-live')
    expect(t.orgName).toBe('console-live')
    expect(t.secret).toBe('TOK_LIVE')
    expect(t.headers['x-opencode-org-id']).toBe('org_LIVE')
    // 🔴 Дверь — из реестра, а не зеновский дефолт: без этого консольная орг умерла бы.
    expect(t.upstreamBase).toBe('https://opencode.ai/inference/go/openai/v1')
  })

  test('без заголовка — заданная active (НЕ подменяется на живую); названной нет — отказ', async () => {
    const mod = await import('../src/modules/spark-responses.js')
    const { reg, toks } = await registryFixture()
    const cfg = {
      sparkApiKey: null, sparkUpstreamUrl: 'https://zen.example', sparkUserAgent: 'ua',
      sparkReasoningEffort: 'minimal' as const, sparkOrgId: null,
      goRegistryPath: reg, goTokensPath: toks,
    }
    const byActive = mod.resolveSparkTarget({ config: cfg, emit: () => {} }, null)
    expect(byActive.orgName).toBe('console-dead')   // заданная active, квоту pickOrg не проверяет
    expect(byActive.secret).toBe('TOK_DEAD')
    // Рельс no-live-account-migration: названной орг нет → отказ, не соседняя.
    expect(() => mod.resolveSparkTarget({ config: cfg, emit: () => {} }, 'uid-ghost')).toThrow(/нет/)
  })

  test('реестр не задан → застывшее окружение, прежнее поведение (совместимость выкатки)', async () => {
    const mod = await import('../src/modules/spark-responses.js')
    const t = mod.resolveSparkTarget({
      config: {
        sparkApiKey: 'K', sparkUpstreamUrl: 'https://zen.example/', sparkUserAgent: 'ua',
        sparkReasoningEffort: 'minimal', sparkOrgId: 'org_FROZEN',
        goRegistryPath: null, goTokensPath: null,
      },
      emit: () => {},
    }, 'uid-ignored')
    expect(t.secret).toBe('K')
    expect(t.headers['x-opencode-org-id']).toBe('org_FROZEN')
    expect(t.upstreamBase).toBe('https://zen.example')
    expect(t.orgName).toBeNull()
  })
})
