import {expect, test} from 'bun:test'
import {RestartGate} from '../src/restart-gate'

test('prepare rejects a stale PID, detached handlers and unknown request counts',()=>{
  const g=new RestartGate()
  expect(g.prepare('0',1,0).status).toBe(409)
  expect(g.prepare(String(process.pid),1,1).status).toBe(423)
  expect(g.prepare(String(process.pid),0,0).status).toBe(423)
  expect(g.held).toBe(false)
})

test('Bun counts the live SSE body after Response returns, including during cancellation', async()=>{
  let t=0
  const gate=new RestartGate(()=>t)
  let stream!:ReadableStreamDefaultController<Uint8Array>
  const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req,s){
    if(req.method==='POST') return gate.prepare(String(process.pid),s.pendingRequests,0)
    if(gate.held) return new Response(null,{status:503})
    return new Response(new ReadableStream<Uint8Array>({start(c){
      stream=c
      c.enqueue(new TextEncoder().encode('data: first\n\n'))
    }}),{headers:{'content-type':'text/event-stream'}})
  }})
  const prepare=async()=>{
    const r=await fetch(server.url,{method:'POST'})
    await r.text()
    return r.status
  }
  try {
    const response=await fetch(server.url)
    expect(await prepare()).toBe(423)
    expect(gate.held).toBe(false)
    stream.enqueue(new TextEncoder().encode('data: last\n\n'))
    stream.close()
    expect(await response.text()).toBe('data: first\n\ndata: last\n\n')
    expect(await prepare()).toBe(200)
    expect((await fetch(server.url)).status).toBe(503)
    t+=15001
    const abort=new AbortController()
    const next=await fetch(server.url,{signal:abort.signal})
    expect(next.status).toBe(200)
    abort.abort()
    await next.text().catch(()=>{})
    for(let i=0;server.pendingRequests && i<100;i++)await Bun.sleep(10)
    expect(await prepare()).toBe(200)
  } finally {await server.stop(true)}
})
