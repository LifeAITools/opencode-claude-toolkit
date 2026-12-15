# Codex v3 admission and capacity tuning

SharedNameLoad.pickBucket considers a new session only. In the local service
CODEX_SHARED_BUCKETS sets the base width of 3 and CODEX_SHARED_BUCKET_MAX
allows growth up to 12. Without an explicit maximum the width stays fixed.
An existing birth or armed approval retains its key. A preview never reserves
traffic. Concurrent approvals can therefore overshoot the target.

The selector ranks verified complete message prefixes on eligible routes.
Projected pressure includes recent traffic, burst decay, outstanding startup
reservations and a margin for the new start. If every route exceeds the local
10 RPM target, try one additional slot. At the ceiling prefer the least
projected load, breaking ties by the usual prefix ranking. The extra range
contracts after traffic history and recent snapshots expire. A continuation
can reopen its original slot. An idle key can still have a warm snapshot.

## Diagnosing a placement

Inspect placement.capacity in the decision and usage ledgers. Width includes
the proposed slot. Saturated describes the range before expansion. Expanded
records the proposal and can be false on the pinned approval of that proposal.
Demand uses completed active UTC minutes within the retained 16 minutes of
dispatch times. It excludes the current minute and the partial oldest minute.
The slot quantiles divide total family RPM by the target, rounded up. They are
lower bounds with perfect balancing. Pinned traffic can require more slots.

Run offline with a weekly usage ledger and one v3 prefix without the slot.
Compare maxima on the same frozen file.

```sh
for maximum in 3 4 5 6 8 12; do
  bun scripts/codex-routing-replay.ts "$LEDGER" "$FAMILY" "$maximum" | jq 'del(.placements)'
done
```

Replay includes only captured requests from sessions with first-turn evidence.
Times are fixed. Simulated matches describe byte overlap only. Observed
counters refer exclusively to the original starts. Check missing counters
separately. Compare first-turn read rates, fresh input, zero reads and peak
pressure across several busy periods before changing limits.

## 2026-12-15 Astra sample

41 starts, 3,251 requests, 161 active minutes. Median demand 2 slots, p90 4,
peak 6 at 60 RPM. Provider counters on the original routes showed 7 zero
reads in 41 starts and 626,688 cached tokens in total.

| Ceiling | Width used | Starts with overlap | Requests above 10 RPM | Above 15 RPM | Peak RPM |
|---:|---:|---:|---:|---:|---:|
| 3 | 3 | 38 | 1861 | 848 | 30 |
| 4 | 4 | 37 | 1557 | 633 | 34 |
| 5 | 5 | 36 | 1407 | 473 | 28 |
| 6–12 | 6 | 35 | 1289 | 424 | 28 |

15 RPM is a comparison point, not a verified subscription threshold.
The ceiling of 12 allows room for growth without allocating slots ahead
of demand. With a one or two request margin the same 35 starts had overlap
but 682 or 531 requests exceeded 15 RPM. Preferring lower pressure over
recency on otherwise equal warm matches yielded 34 matches and 467 above
15 RPM. Retain the three request margin and recency tie breaker for now.

First post-deploy SDK check used an existing idle slot at loads 0/10/5.
74,817 shared complete message bytes gave a proportional estimate of 21,358.
Actual first read was 18,432 of 58,348 tokens, then 55,789 of 58,775.
This verifies reuse on the chosen route. Expansion under simultaneous
saturation was exercised in tests and offline replay.
