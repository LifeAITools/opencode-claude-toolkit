import {test,expect} from 'bun:test'
import {forecastBirth,reconcile} from './codex-forecast'
import {SharedNameLoad,type BucketAudit} from './codex-cache-header'
import {COLD_IDLE_MS} from './codex-cold-guard'
import {compareBytes} from './codex-bytes'
const prefix='shared:gpt-6.3-astra:v3-'+ 'a'.repeat(24)
const name=prefix+':0'
const make=(tail:string)=>({model:'gpt-6.3-astra',input:['🚀 shared',tail].map(text=>({type:'message',role:'user',content:[{type:'input_text',text}]})),prompt_cache_key:name,stream:true,max_output_tokens:500})
const body=make('project A'), raw=Buffer.from(JSON.stringify(body))
const prior=Buffer.from(JSON.stringify(make('project B')))
const match=compareBytes(prior,raw,body)
test('only whole messages contribute, samples survive restart, reported zero is distinct from unknown',()=>{
  let t=1000
  const load=new SharedNameLoad(()=>t)
  load.complete('a',name,'',undefined,{file:'a',sha256:'b'},'account')
  t+=300
  let view:BucketAudit|undefined
  const pick=()=>load.pickBucket(prefix,2,1,'',undefined,v=>view=v,()=>match,'account')
  expect(pick()).toBe(0)
  const f=forecastBirth(name,view,body.input,raw.length,100,[])!
  expect(f.ageMs).toBe(300)
  expect(f.messageBytes).toBeLessThan(match.inputPrefixBytes)
  expect(f.read).toBe(Math.round(100*f.messageBytes/raw.length))
  expect(reconcile(f,'reported',0)?.outcome).toBe('miss_with_overlap')
  expect(reconcile(f,'missing',0)?.outcome).toBe('unknown')
  expect(reconcile(f,'invalid',0)?.outcome).toBe('unknown')
  for(const n of [0,11,45])load.observe(f.group!,n)
  const copy=new SharedNameLoad(()=>t)
  copy.restore(JSON.parse(JSON.stringify(load.snapshot())))
  const estimate=(key=name)=>forecastBirth(key,view,body.input,raw.length,100,copy.readings())
  expect(estimate()).toMatchObject({samples:3,misses:1,median:11})
  expect(estimate(prefix+':1')).toMatchObject({samples:0})
  expect(estimate('other')).toBeUndefined()
  load.record(name)
  expect(pick()).toBe(1)
  expect(estimate(prefix+':1')).toMatchObject({reason:'limit',read:null})
  t+=COLD_IDLE_MS
  pick()
  expect(estimate()).toMatchObject({reason:'none',read:null})
})

import {compareLive} from './codex-forecast'
import type {CodexUsageRow} from './codex-usage-ledger'
test('diagnostics cross versions and private keys but exclude expired, future, foreign account and model',()=>{
  const now=Date.now()
  const row=(sha256:string,age=1,accountHash='a',model=body.model)=>({
    model,at:new Date(now-age).toISOString(),freshIn:5,cachedIn:0,
    cache:{snapshot:{sha256},bindingHash:'hash',accountHash}
  } as CodexUsageRow)
  const rows=[row('legacy'),row('private'),row('gone'),row('expired',COLD_IDLE_MS),row('future',-1),row('other',1,'b'),row('different',1,'a','sol')]
  const view=compareLive(rows,body.model,'a',now,r=>r.sha256==='gone'?undefined:{...match,sameKey:false})
  expect(view.summary).toMatchObject({checked:2,otherKey:2,live:3,best:{sameKey:false,messageBytes:match.sharedMessageBytes}})
  expect(view.traces.map(t=>t.sha256)).toEqual(['legacy','private','gone'])
  expect(JSON.stringify(view.summary)).not.toContain('legacy')
})

import {prefixGroup} from './codex-forecast'
test('TorqHub: past hit cannot overrule capacity, only an existing approval pins the route',()=>{
  let t=1000
  const load=new SharedNameLoad(()=>t)
  const groupOf=(key:string,bytes:number)=>prefixGroup(key,body.input,bytes)
  const group=groupOf(name,match.sharedMessageBytes!)
  load.complete('ldx',name,'',undefined,{file:'ldx',sha256:'sha'},'account')
  for(let i=0;i<14;i++)load.record(name)
  let view:BucketAudit|undefined
  const pick=(approved?:number)=>load.pickBucket(prefix,3,10,'',undefined,v=>view=v,()=>match,'account',approved)
  expect(pick()).toBe(1)
  load.observe(group,18432)
  expect(pick()).toBe(1)
  expect(view?.pressure?.[0].rpm).toBe(14)
  expect(pick(0)).toBe(0)
  expect(pick(1)).toBe(1)
  load.observe(group,0)
  expect(pick()).toBe(1)
  load.observe(group,18432)
  load.complete('other',prefix+':2','',undefined,{file:'other',sha256:'sha'},'account')
  expect(pick()).toBe(2)
  expect(view?.warmOverflow).toBeUndefined()
  t+=COLD_IDLE_MS
  expect(pick()).toBe(0)
  expect(view?.winner).toBeUndefined()
})

test('TorqHub replay: recent pressure, outstanding starts, durable recovery and five idle minutes',()=>{
  let t=1_000_000
  const load=new SharedNameLoad(()=>t)
  const pick=(l=load)=>l.pickBucket(prefix,3,10)
  for(let i=0;i<3;i++)load.record(name,'root'+i,3)
  expect(pick()).toBe(1)
  load.record(name,'root0')
  expect(pick()).toBe(1)
  for(let i=4;i<29;i++)load.record(name)
  t+=61_000
  const copy=new SharedNameLoad(()=>t)
  copy.restore(JSON.parse(JSON.stringify(load.snapshot())))
  expect(copy.perMinute(name)).toBe(0)
  expect(pick(copy)).toBe(1)
  t+=317_000
  let view:BucketAudit|undefined
  expect(copy.pickBucket(prefix,3,10,'',undefined,v=>view=v)).toBe(0)
  expect(view?.pressure?.[0]).toMatchObject({rpm:0,requests5m:0,peak15m:29,projected:3,pending:0})
  t+=900_000
  expect(copy.snapshot().hits).toEqual([])
})

import {pressure} from './codex-pressure'
test('the first peak in the chart includes requests just before the chart boundary',()=>{
  expect(pressure([1000,59000,61000],960000,10,true)).toMatchObject({peak15m:2,rpm:0,projected:3})
  expect(pressure([1000,59000,61000],961000,10,true).peak15m).toBe(0)
})
