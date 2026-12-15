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

test('same message bytes: keep family locality, favour matching instructions within a live age band',()=>{
  let t=1000
  const load=new SharedNameLoad(()=>t)
  const add=(i:number,trunk:string)=>load.complete('s'+i,prefix+':'+i,'',trunk,{file:String(i),sha256:'fake'},'account')
  const pick=(family?:string)=>load.pickBucket(prefix,3,10,'',family?{trunk:family,parent:null}:undefined,
    undefined,ref=>({...match,sameInstructions:ref.file==='1'}),'account')
  add(1,'old')
  t+=20_000
  add(0,'new')
  expect(pick()).toBe(1)
  expect(pick('new')).toBe(0)
  t+=60_000
  add(0,'new')
  expect(pick()).toBe(0)
  expect(pick('old')).toBe(1)
})

test('learn only finished startup minutes, never pool unrelated families, preserve pending reservations across restart',()=>{
  let t=1000
  const load=new SharedNameLoad(()=>t)
  const inspect=(l:SharedNameLoad,key=prefix,instructions='a')=>{
    let view:BucketAudit|undefined
    l.pickBucket(key,3,10,instructions,undefined,v=>view=v)
    return view!
  }
  for(let i=0;i<5;i++){
    load.record(name,'x'+i,8,'a')
    for(let n=1;n<6;n++)load.record(name,'x'+i)
  }
  expect(inspect(load).startup).toMatchObject({expected:8,samples:0})
  const copy=new SharedNameLoad(()=>t)
  copy.restore(JSON.parse(JSON.stringify(load.snapshot())))
  expect(inspect(copy).pressure?.[0].pending).toBe(10)
  t+=60_000
  expect(inspect(copy).startup).toMatchObject({expected:6,samples:5,scope:'instructions'})
  expect(inspect(copy,prefix,'unknown').startup).toMatchObject({expected:6,scope:'family'})
  expect(inspect(copy,prefix.replace('3-astra','2-sol')).startup?.samples).toBe(0)
  t+=6*3600_000
  expect(inspect(copy).startup?.scope).toBe('prior')
})

test('a moderate past burst decays without opening a needless cold bucket',()=>{
  const load=new SharedNameLoad(()=>t)
  let t=1000
  for(let i=0;i<9;i++)load.record(name)
  t+=90_000
  for(let i=0;i<4;i++)load.record(name)
  expect(load.pickBucket(prefix,3,10)).toBe(0)
  load.record(name,'fresh',8,'role')
  expect(load.pickBucket(prefix,3,10)).toBe(1)
})

import {replay} from '../scripts/codex-routing-replay'
import {createHash} from 'node:crypto'
test('replay keeps simulated pins, rejects foreign routes and never borrows a response still in flight',()=>{
  function row(id:string,at:number,end:number){
    return {sessionId:id,cacheArm:'shared',at:new Date(end).toISOString(),freshIn:5,cachedIn:0,
      placement:{selected:0},inventory:{traces:[{sha256:'first',match}]},
      cache:{phase:'first',snapshot:{file:'test-'+at,sha256:id},accountHash:'a',
        bindingHash:createHash('sha256').update(name).digest('hex')}}
  }
  const rows=[row('first',1000,2000),row('parallel',1500,3000),row('later',80000,81000)]
  const result=replay(rows as any,prefix)
  expect(result.placements.map(v=>v.bytes)).toEqual([0,0,match.sharedMessageBytes!])
  expect(replay(rows as any,prefix.replace('3-astra','2-sol')).summary.starts).toBe(0)
})

test('v3 grows only on saturation, honours grants, restores real load and retires idle overflow',()=>{
  let t=60000
  let load=new SharedNameLoad(()=>t)
  let view!:BucketAudit
  const pick=(approved?:number,max=5,key=prefix)=>load.pickBucket(key,3,10,'',undefined,
    v=>view=v,()=>match,'account',approved,max)
  const burst=(i:number,key=prefix)=>{for(let j=0;j<8;j++)load.record(key+':'+i)}
  burst(0); burst(1)
  expect(pick()).toBe(2)
  burst(2)
  expect(pick(undefined,3)).toBeLessThan(3)
  const snapshot=load.snapshot()
  expect(pick()).toBe(3)
  expect(view.capacity?.expanded).toBe(true)
  expect(pick()).toBe(3)
  expect(load.snapshot()).toEqual(snapshot)
  burst(3)
  load.complete('extra',prefix+':3','',undefined,{file:'a',sha256:'b'},'account')
  const copy=new SharedNameLoad(()=>t)
  copy.restore(load.snapshot())
  load=copy
  expect(pick()).toBe(4)
  expect(pick(3)).toBe(3)
  expect(view.capacity?.expanded).toBe(false)
  burst(4)
  expect(pick()).toBeLessThan(5)
  expect(view.capacity?.saturated).toBe(true)
  t+=60000
  pick()
  expect(view.capacity?.demand).toEqual({activeMinutes:1,p50Slots:4,p90Slots:4,peakSlots:4,peakRpm:40})
  t+=16*60000
  expect(pick()).toBe(3)
  expect(view.capacity?.width).toBe(4)
  t+=COLD_IDLE_MS
  expect(pick()).toBe(0)
  expect(view.capacity?.width).toBe(3)
  expect(pick(4)).toBe(4)
  expect(pick()).toBe(0)
  const legacy=prefix.replace('v3-','v2-')
  for(let i=0;i<3;i++){burst(i,legacy);burst(i,legacy)}
  expect(pick(undefined,5,legacy)).toBeLessThan(3)
})
