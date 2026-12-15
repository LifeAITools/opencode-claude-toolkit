// Diagnostic only. Neither the approval binding nor the cold guard consumes
// a predicted hit. A different tool schema or key cannot borrow these samples.
import { createHash } from 'node:crypto'
import type { BucketAudit } from './codex-cache-header'
import { COLD_IDLE_MS } from './codex-cold-guard'
import { splitBucket } from './codex-dsh-layout'
export type Sample = { at:number; group:string; read:number }
// Same bucket (which includes account, model, tools and effort), same bytes.
// Only reported first-turn counters in this group count as observations.
export function prefixGroup(name:string,input:unknown[],messageBytes:number){
  return createHash('sha256').update(name).update('\0').update(Buffer.from(JSON.stringify(input)).subarray(0,messageBytes)).digest('hex')
}
export function forecastBirth(name:string, placement:BucketAudit|undefined, input:unknown[], bytes:number, total:number, samples:Sample[]) {
  if (!placement || !splitBucket(name)) return
  const p=placement, winner=p.winner
  const ageMs=winner ? p.at-winner.at : null
  const messageBytes=winner ? p.neighbour?.inputPrefixBytes ?? 0 : 0
  const reason=winner?'match':p.candidates.some(c=>c.excluded)?'limit':'none'
  const base={reason,capacity:p.capacity,pressure:p.pressure?.[p.selected], ...(p.warmOverflow && {warmOverflow:true}), reserved:!!p.reserved, load:p.loads[p.selected]??0,cap:p.cap,candidates:p.candidates.length,
    ageMs,remainingMs:ageMs===null?null:Math.max(0,COLD_IDLE_MS-ageMs),messageBytes}
  if (!messageBytes || messageBytes>bytes || ageMs===null || ageMs<0 || ageMs>=COLD_IDLE_MS)
    return {...base,read:null,group:null}
  // compareBytes measures the serialized array through the final full user
  // item. A shared JSON fragment, tool bytes or instruction tail adds no credit.
  const group=prefixGroup(name,input,messageBytes)
  const observations=samples.filter(s=>s.group===group && s.at<=p.at && p.at-s.at<COLD_IDLE_MS && Number.isSafeInteger(s.read) && s.read>=0)
  const lastHit=observations.findLast(s=>s.read>0)
  const reads=observations.map(s=>s.read).sort((a,b)=>a-b)
  const n=reads.length
  return {...base,group,lastHitAgeMs:lastHit?p.at-lastHit.at:null,read:Math.round(total*messageBytes/bytes),samples:n,misses:reads.filter(r=>r===0).length,
    median:n?Math.round((reads[Math.floor((n-1)/2)]!+reads[Math.floor(n/2)]!)/2):null}
}
export type Forecast=NonNullable<ReturnType<typeof forecastBirth>>
export function reconcile(f:Forecast|undefined,counter:string,actual:number) {
  if (!f) return
  if (counter!=='reported') return {outcome:'unknown'}
  return {outcome:actual===0?(f.read?'miss_with_overlap':'cold'):'hit', delta:f.read===null?null:actual-f.read}
}

import type { ByteMatch, ByteRef } from './codex-bytes'
import type { CodexUsageRow } from './codex-usage-ledger'

// This inventory is intentionally independent of SharedNameLoad. A legacy,
// private or over-cap route is still evidence about the formatted prompt.
// Never move a live session, renew a lease or discount the guard on this basis.
export function compareLive(rows:Iterable<CodexUsageRow>, model:string, accountHash:string, now:number, compare:(ref:ByteRef)=>ByteMatch|undefined) {
  const traces:Array<{sha256:string; binding:string; ageMs:number; match?:ByteMatch}>=[]
  let best: {inputPrefixBytes:number; messageBytes:number; sameKey:boolean; sameTools:boolean; sameInstructions:boolean}|undefined
  let checked=0,otherKey=0,live=0
  for(const row of rows){
    const ageMs=now-Date.parse(row.at)
    if(!row.cache || row.cache.accountHash!==accountHash || model!==row.model ||
       !(ageMs>=0 && ageMs<COLD_IDLE_MS) || !(row.freshIn+row.cachedIn>0))continue
    live++
    const ref=row.cache.snapshot
    if(!ref)continue
    const match=compare(ref)
    traces.push({sha256:ref.sha256,binding:row.cache.bindingHash,ageMs,match})
    if(!match)continue
    checked++
    if(!match.sameKey)otherKey++
    const {inputPrefixBytes,sameTools,sameKey,sameInstructions}=match
    if(!best || inputPrefixBytes>best.inputPrefixBytes ||
      (inputPrefixBytes===best.inputPrefixBytes && Number(sameKey)*2+Number(sameTools)>Number(best.sameKey)*2+Number(best.sameTools)))
      best={inputPrefixBytes,messageBytes:match.sharedMessageBytes??0,sameTools,sameKey,sameInstructions}
  }
  return {summary:{live,checked,otherKey,best},traces}
}
export type Comparison=ReturnType<typeof compareLive>['summary']
