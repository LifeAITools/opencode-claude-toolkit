/**
 * Что дверь Codex делает с картинками и файлами на пути к моделям ChatGPT (вопрос фаундера 12.12.2026, TG 107108).
 *
 * До этого файла перевод картинок не охранял НИ ОДИН тест, хотя через него идёт всё зрение GPT-моделей. Живое
 * подтверждение (12.12): в 508 сохранённых запросах 11 картинок дошли как `input_image` с `data:image/png;base64,…`.
 * Здесь — те случаи, которых в живом трафике не было: другие форматы, URL, картинка в результате инструмента, отказ.
 */
import { describe, expect, test } from 'bun:test'
import { translateImageBlock, translateToResponsesBody } from './spark-translate'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='
const b64 = (data: string, media_type?: string) => ({ type: 'image', source: { type: 'base64', data, ...(media_type ? { media_type } : {}) } }) as any
const req = (content: any, role: 'user' | 'assistant' = 'user') => ({ model: 'gpt-6.2-sol', max_tokens: 100, messages: [{ role, content }] }) as any

describe('translateImageBlock', () => {
  test('base64 with a media type becomes a data URL with that type', () => {
    expect(translateImageBlock(b64(PNG, 'image/png'))).toEqual({ type: 'input_image', image_url: `data:image/png;base64,${PNG}` })
    expect(translateImageBlock(b64('/9j/AAAA', 'image/jpeg')).image_url).toBe('data:image/jpeg;base64,/9j/AAAA')
  })
  test('without a media type the type is read from the bytes, for each supported format', () => {
    expect(translateImageBlock(b64(PNG)).image_url.startsWith('data:image/png;base64,')).toBe(true)
    expect(translateImageBlock(b64('/9j/4AAQSkZJRg==')).image_url.startsWith('data:image/jpeg;base64,')).toBe(true)
    expect(translateImageBlock(b64('R0lGODlhAQABAAAAACw=')).image_url.startsWith('data:image/gif;base64,')).toBe(true)
    expect(translateImageBlock(b64('UklGRiQAAABXRUJQVlA4')).image_url.startsWith('data:image/webp;base64,')).toBe(true)
  })
  test('unknown bytes and no media type are REFUSED, not guessed', () => {
    expect(() => translateImageBlock(b64('AAAAAAAAAAAA'))).toThrow(/refusing instead of guessing/)
  })
  test('a url image is passed as a url', () => {
    expect(translateImageBlock({ type: 'image', source: { type: 'url', url: 'https://x.test/a.png' } } as any)).toEqual({ type: 'input_image', image_url: 'https://x.test/a.png' })
  })
  test('an image with neither payload is refused loudly', () => {
    expect(() => translateImageBlock({ type: 'image', source: { type: 'base64' } } as any)).toThrow(/without base64\/url payload/)
  })
})

describe('images inside a request', () => {
  test('a user message with text and an image keeps both, in one message, text first', () => {
    const { body } = translateToResponsesBody(req([{ type: 'text', text: 'что на картинке?' }, b64(PNG, 'image/png')]))
    const user = (body.input as any[]).find(i => i.role === 'user')
    expect(user.content.map((c: any) => c.type)).toEqual(['input_text', 'input_image'])
  })
  test('an image-only user message is not dropped', () => {
    const { body } = translateToResponsesBody(req([b64(PNG, 'image/png')]))
    expect((body.input as any[]).some(i => i.role === 'user' && i.content.some((c: any) => c.type === 'input_image'))).toBe(true)
  })
  test('an image in a tool result rides in a user message right after the tool output (the output itself is text-only)', () => {
    const { body } = translateToResponsesBody({
      model: 'gpt-6.2-sol', max_tokens: 100,
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'screenshot', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'готово' }, b64(PNG, 'image/png')] }] },
      ],
    } as any)
    const types = (body.input as any[]).map(i => i.type === 'function_call_output' ? 'output' : i.type === 'message' ? `msg:${i.role}` : i.type)
    expect(types).toEqual(['function_call', 'output', 'msg:user'])
    const out = (body.input as any[])[1]
    expect(out.output).toBe('готово')                                   // текст результата не потерян
    expect(((body.input as any[])[2].content[0]).type).toBe('input_image')
  })
  test('a document (pdf) is refused loudly rather than silently dropped', () => {
    expect(() => translateToResponsesBody(req([{ type: 'text', text: 'прочти' }, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } }]))).toThrow(/unsupported user content block/)
    expect(() => translateToResponsesBody(req([{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } }]))).toThrow(/unsupported user content block/)
  })
})
