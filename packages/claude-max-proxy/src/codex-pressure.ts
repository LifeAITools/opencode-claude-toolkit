// A target for new placements only. Moving a running session or delaying its
// next tool result to satisfy an RPM target can itself cause a cold rewrite.
// Keep a full minute before the oldest peak endpoint in the 15-minute chart.
export const HISTORY_MS = 16 * 60_000
export function pressure(times: readonly number[], now:number, cap:number, adaptive:boolean, pending=0) {
  let left=0, peak15m=0, requests5m=0, rpm=0, recentPeak=0
  for (let i=0; i<times.length; i++) {
    const t=times[i]!
    if(t>now) break
    while(left<=i && times[left]! <= t-60_000) left++
    const count=i-left+1
    if(t>now-900_000)peak15m=Math.max(peak15m,count)
    if(t>now-300_000) {
      requests5m++
      if(t>now-60_000) rpm++
      // A burst just outside the last minute still predicts competing
      // continuations. Let it decay to zero after five idle minutes.
      recentPeak=Math.max(recentPeak,count*Math.min(1,(300_000-(now-t))/240_000))
    }
  }
  // Reserve a small part of the target for the new agent's first tool
  // round trips. This is a conservative heuristic, not a provider limit.
  const reserve=adaptive ? Math.max(1,Math.ceil(cap/4)) : 1
  // A retired burst must not force a new cold slot when demand has fallen.
  // Keep the 5-minute floor and a bounded margin for a burst returning.
  // Severe peaks keep the full decay, including the first minute after a spike.
  const margin = recentPeak>cap*1.5 ? recentPeak : Math.min(recentPeak,rpm+reserve)
  const projected=reserve+pending+(adaptive ? Math.ceil(Math.max(rpm,requests5m/5,margin)) : rpm)
  return {rpm,requests5m,peak15m,projected,reserve,pending}
}


// Measure the full startup minute even after the initial reservation is spent.
// A sample is admitted only after a complete minute. Keep the model/account/
// tools family isolated and use a local instruction cohort only when populated.
export type Start = {id:string;name:string;at:number;left:number;seen?:number;cohort?:string}
export function startupDemand(starts:Start[],now:number,family:string,cohort:string,cap:number){
  const eligible=starts.filter(s=>s.name.slice(0,s.name.lastIndexOf(':'))===family &&
      now-s.at>=60_000 && now-s.at<6*3600_000 && (s.seen??0)>0)
  const local=eligible.filter(s=>s.cohort===cohort)
  const sample=(local.length>=5?local:eligible).slice(-32).map(s=>s.seen!).sort((a,b)=>a-b)
  // Cold start: leave one quarter of the target for a short neighbouring
  // launch. Once measured, reserve the median, bounded by the local target.
  const expected=sample.length>=5?Math.min(cap,sample[Math.floor(sample.length/2)]!):Math.ceil(cap*0.75)
  return {expected,samples:sample.length,scope:sample.length<5?'prior':local.length>=5?'instructions':'family'}
}
