"""Read-only, as-of comparison of continuing vs starting a clean session.

This is a cost diagnostic, not guard input. Never substitute a short prefix
for the actual posted snapshot. The model cannot infer residency from bytes.
"""
from statistics import median


def unchanged(m):
    return all(m.get(k) is True for k in
               ('sameKey', 'sameTools', 'sameInstructions', 'sameChoice', 'sameReasoning'))


def scenarios(cold, warm, restart, recovery=0, later_savings=0):
    """Compare fresh tokens in two outcomes, including the cost of rebuilding context.

    later_savings is the cumulative reduction in *fresh* tokens for the clean
    option over the remaining task. Do not count the entire input on each hit.
    """
    if not 0 <= warm < cold or min(restart, recovery, later_savings) < 0:
        return None
    alternative = restart + recovery - later_savings
    return dict(coldFresh=cold, warmFresh=warm, cleanStartFresh=restart,
                recovery=recovery, laterSavings=later_savings,
                breakEvenPct=round(100*(cold-alternative)/(cold-warm), 2),
                cleanEvenIfWarm=alternative <= warm,
                reuseEvenIfCold=alternative >= cold)


def assess(history, blocked, horizon):
    """Use only the same session's measurements strictly before the stop."""
    rows = [r for r in history if r['at'] < blocked['at']]
    if len(rows) < 3 or blocked.get('reason') != 'history_changed':
        return None
    last = rows[-1]
    cache = last.get('cache') or {}
    m = blocked.get('match') or {}
    if not unchanged(m) or not cache.get('snapshot') or cache.get('inputBytes') != m.get('oldInputBytes'):
        return None
    scope = ('accountHash', 'bindingHash', 'headDigest', 'choiceHash')
    def comparable(r):
        old = r.get('cache') or {}
        return (r.get('model') == last.get('model') and r.get('cacheCounter') == 'reported'
                and all(cache.get(k) and old.get(k) == cache[k] for k in scope))
    if not comparable(last) or not comparable(rows[0]) or rows[0]['cache'].get('phase') != 'first':
        return None
    # Follow the full append chain through repeated warm ticks. Only accept
    # an earlier real input wholly covered by BOTH measured comparisons.
    target = m['inputPrefixBytes']
    clean = None
    for earlier, later in reversed(list(zip(rows, rows[1:]))):
        link = later['cache'].get('match') or {}
        if not comparable(earlier) or not unchanged(link):
            return None
        size = earlier['cache'].get('inputBytes')
        if not size or link.get('oldInputBytes') != size or link.get('inputPrefixBytes') != size:
            return None
        if size <= target:
            clean = earlier
            break
    if not clean:
        return None
    # Ratio and tail from real adjacent appends only. Missing counters or
    # interrupted generations cannot be treated as evidence of a zero read.
    gaps, rates = [], []
    for before, after in zip(rows, rows[1:]):
        if after['at'] > clean['at'] or not comparable(before) or not comparable(after):
            continue
        link = after['cache'].get('match') or {}
        if not unchanged(link) or link.get('oldInputBytes') != link.get('inputPrefixBytes'):
            continue
        prior = before['freshIn'] + before['cachedIn']
        added = link['inputBytes'] - link['oldInputBytes']
        increase = after['freshIn'] + after['cachedIn'] - prior
        if after['cachedIn'] > 0 and added > 0 and increase > 0:
            gaps.append(max(0, prior-after['cachedIn']))
            rates.append(increase/added)
    if len(gaps) < 3:
        return None
    delta = m['inputBytes'] - clean['cache']['inputBytes']
    if delta < 0:
        return None
    added = round(delta*median(rates))
    warm = round(median(gaps)) + added
    cold = clean['cachedIn'] + clean['freshIn'] + added
    first = rows[0]
    idle = blocked.get('idleMs')
    cases = {k: scenarios(cold, warm, restart) for k, restart in (
        ('repeatInitialRead', first['freshIn']), ('coldStart', first['freshIn']+first['cachedIn']))}
    return dict(mode='shadow', cleanAt=clean['at'], cleanBytes=clean['cache']['inputBytes'],
                lastAt=last['at'], lastRead=last['cachedIn'], addedBytes=delta,
                addedTokensEstimate=added, samples=len(gaps), medianGap=median(gaps),
                localWindowAtStop=isinstance(idle, int) and 0 <= idle < horizon*1000,
                scenarios=cases)
