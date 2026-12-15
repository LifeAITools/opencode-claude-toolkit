// bun scripts/codex-routing-replay.ts <usage.jsonl> <v3-family-without-slot> [max]
// Counterfactual placements, fixed request times. Replay never assumes a
// provider hit on a different route, never reconstructs text or calls a model.
import {createHash} from 'node:crypto'
import {readCodexUsage,type CodexUsageRow} from '../src/codex-usage-ledger'
import {SharedNameLoad,type BucketAudit} from '../src/codex-cache-header'
import {capacityDemand} from '../src/codex-pressure'
import {splitBucket} from '../src/codex-dsh-layout'

export function replay(rows:CodexUsageRow[],prefix:string, slots=3, cap=10, max=slots){
  if(!splitBucket(prefix+':0'))throw Error('expected one v3 family')
  const births=new Map<string,CodexUsageRow>()
  for(const r of rows){
    if(!r.sessionId || !r.placement || !r.inventory || r.cache?.phase!=='first')continue
    // Match assessCodexInput's binding before virtual relocation.
    const binding=createHash('sha256').update(prefix+':'+r.placement.selected).digest('hex')
    if(r.cache.bindingHash===binding && r.cacheArm==='shared')births.set(r.sessionId,r)
  }
  let now=0
  const load=new SharedNameLoad(()=>now)
  const pins=new Map<string,number>(),times=Array.from({length:64},()=>[] as number[])
  // These counters describe only the original route. Never attribute a
  // reported read to a simulated slot or count a missing counter as a miss.
  const observed={reported:0,missing:0,zero:0,cachedTokens:0,overflowStarts:0}
  const sentAt:number[]=[]
  const summary={expanded:0,width:0,aboveTarget:0,starts:0,matched:0,commonBytes:0,requests:0,above15:0,peak:0}
  const events=rows.flatMap(row=>{
    if(!row.sessionId || !births.has(row.sessionId) || !row.cache?.snapshot)return []
    const sent=Number(row.cache.snapshot.file.split('-').at(-1))
    const ended=Date.parse(row.at)
    if(!Number.isSafeInteger(sent)||!Number.isFinite(ended)||sent>ended)return []
    return [{at:sent,row,complete:false},{at:ended,row,complete:true}]
  }).sort((a,b)=>a.at-b.at)
  const placements=[]
  for(const {at,row:r,complete} of events){
    now=at
    const id=r.sessionId!
    let slot=pins.get(id)
    if(complete){
      if(slot!==undefined && !r.headChanged && r.cachedIn+r.freshIn>0)
        load.complete(id,prefix+':'+slot,r.instrHash??'',r.trunk,r.cache!.snapshot,r.cache!.accountHash)
      continue
    }
    let view:BucketAudit|undefined
    if(slot===undefined){
      if(r!==births.get(id))continue
      if(r.placement?.capacity && r.placement.selected>=r.placement.capacity.base)observed.overflowStarts++
      if(r.cacheCounter==='reported'){
        observed.reported++
        if(r.cachedIn===0)observed.zero++
        observed.cachedTokens+=r.cachedIn
      }else observed.missing++
      const matches=new Map(r.inventory!.traces.map(x=>[x.sha256,x.match]))
      slot=load.pickBucket(prefix,slots,cap,r.instrHash??'',r.trunk?{trunk:r.trunk,parent:null}:undefined,
        v=>{view=v}, ref=>{
          const m=matches.get(ref.sha256)
          // Both ends now have the simulated bucket key. Only bytes before
          // that key, with the original tool and reasoning checks, can count.
          return m && {...m,sameKey:true}
        },r.cache!.accountHash,undefined,max)
      if(view?.capacity?.expanded)summary.expanded++
      summary.width=Math.max(summary.width,slot+1)
      pins.set(id,slot)
      const bytes=view?.neighbour?.inputPrefixBytes??0
      summary.starts++
      if(bytes)summary.matched++
      summary.commonBytes+=bytes
      placements.push({at,slot,bytes})
    }
    const rpm=times[slot]!
    while(rpm.length && rpm[0]!<=now-60000)rpm.shift()
    rpm.push(now)
    sentAt.push(now)
    if(rpm.length>cap)summary.aboveTarget++
    summary.requests++
    if(rpm.length>15)summary.above15++
    summary.peak=Math.max(summary.peak,rpm.length)
    load.record(prefix+':'+slot,id,view?.startup?.expected,r.instrHash??'')
  }
  return {summary,observed,placements,demand:capacityDemand(sentAt,now,cap,sentAt[0]??now)}
}
if(import.meta.main){
  const [file,prefix,max="3"]=process.argv.slice(2)
  if(!file || !prefix)throw Error('usage: codex-routing-replay.ts ledger family [max]')
  if(!Number.isInteger(Number(max)) || Number(max)<3 || Number(max)>64)throw Error('expected max from 3 to 64')
  const result=replay(readCodexUsage(file),prefix,3,10,Number(max))
  if(!result.summary.starts)throw Error('no matching first-turn evidence')
  console.log(JSON.stringify(result))
}
