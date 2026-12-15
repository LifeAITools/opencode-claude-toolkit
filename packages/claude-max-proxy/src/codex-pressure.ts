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
  const projected=reserve+pending+(adaptive ? Math.ceil(Math.max(rpm,requests5m/5,recentPeak)) : rpm)
  return {rpm,requests5m,peak15m,projected,reserve,pending}
}
