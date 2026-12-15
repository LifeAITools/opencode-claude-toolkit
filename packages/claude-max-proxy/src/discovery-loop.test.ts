import { expect, test } from 'bun:test'
import { transformResponsesSSEToAnthropic } from './spark-translate'

async function replay(name: string, parts: string[], finish: boolean, hang = false) {
  let cancelled = false, completed = 0
  const failures: string[] = []
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      const emit = (event: object) => c.enqueue(new TextEncoder().encode('data: '+JSON.stringify(event)+'\n\n'))
      emit({type:'response.output_item.added', item:{type:'function_call',name,id:'a'}})
      for (const delta of parts) emit({type:'response.function_call_arguments.delta', item_id:'a',delta})
      if (finish) emit({type:'response.output_item.done',item:{id:'a'}})
      if (!hang) c.close()
    },
    cancel() { cancelled = true }
  })
  const response = await transformResponsesSSEToAnthropic(new Response(body), {
    messageId:'test', model:'test', onFailure:f=>failures.push(f.code!), onComplete:()=>{completed++}
  })
  const text = await response.text()
  return {text, cancelled, completed, failures}
}
test('stop discovery before dispatch even without a terminal event', async () => {
  for (const parts of [['_abc'.repeat(500)], Array(600).fill('foo_bar').join('').match(/.{1,13}/g)!]) {
    const r = await replay('wire_lookaround',['{"command":"', ...parts],false,true)
    expect(r.cancelled).toBe(true)
    expect(r.failures).toEqual(['tool_argument_loop'])
    expect(r.completed).toBe(0)
    expect(r.text).toContain('invalid_request_error')
    expect(r.text).not.toMatch(/content_block_stop|message_stop/)
  }
})
test('unrelated data and normal discovery survive, truncated tools fail closed', async () => {
  for (const [name,value] of [['write','test'.repeat(5000)],['wire_lookaround','comments.list']]) {
    const r = await replay(name!,[JSON.stringify({command:value})],true)
    expect(r.completed).toBe(1)
    expect(r.text).toContain('message_stop')
  }
  expect((await replay('wire_lookaround',['{'],false)).failures).toEqual(['unfinished_tool'])
})
test('client cancellation releases upstream and records exactly one terminal event', async () => {
  let stopped = 0
  const events: string[] = []
  const upstream = new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: {"type":"response.created"}\n\n')) },
    cancel() { stopped++ }
  }))
  const out = await transformResponsesSSEToAnthropic(upstream, {
    messageId:'test', model:'test', onFailure:f=>events.push(f.code!), onComplete:()=>events.push('complete')
  })
  await out.body!.cancel()
  await Bun.sleep(5)
  expect(stopped).toBe(1)
  expect(events).toEqual(['client_aborted'])
})
