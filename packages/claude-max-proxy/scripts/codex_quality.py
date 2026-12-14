"""Reconstruct cache quality from completed turns. No traffic or prompt content."""
from collections import Counter, defaultdict, deque
from datetime import datetime
import json

from codex_attribution import store

HORIZON = 300
WINDOW = 86400


def stamp(value):
    return datetime.fromisoformat(value).timestamp()


def quality(rows, births, owners, end):
    names = births.get('names', {})
    sessions = births.get('sessions', {})
    groups = defaultdict(Counter)
    causes = Counter()
    timeline = []
    first = []
    alerts = []
    prior = {}
    seen = set()
    for r in sorted(rows, key=lambda x: x['at']):
        sid = r['sessionId']
        at = stamp(r['at'])
        cache = r.get('cache') or {}
        total = r['cachedIn'] + r['freshIn']
        if not sid or not total or at >= end:
            continue
        born = sessions.get(sid, 0) / 1000
        arm = r.get('cacheArm') or 'unknown'
        head = (cache.get('accountHash'), r['model'], r.get('toolsHash'), r.get('instrHash'))
        owner = owners.get(sid, {})
        kind = owner.get('kind', 'unknown')
        base = dict(sessionId=sid, model=r['model'], arm=arm, bucket=names.get(sid),
                    trunk=r.get('trunk') or births.get('heads', {}).get(sid, {}).get('trunk'), kind=kind, project=owner.get('project'), profession=owner.get('profession'),
                    at=r['at'], cached=r['cachedIn'], fresh=r['freshIn'], total=total,
                    readPct=round(100 * r['cachedIn'] / total, 2))
        is_first = sid not in seen and 'first_turn' in cache.get('risk', []) and 0 < born <= at
        seen.add(sid)
        if all(head) and not r.get('headChanged'):
            timeline.append((at, 1, head, sid, base))
        if at >= end - WINDOW:
            if is_first:
                timeline.append((born, 0, head, sid, base))
            if cache:
                phase = 'first' if is_first else 'continuation'
                group = groups['/'.join((r['model'], kind, arm, phase))]
                group.update(turns=1, hits=int(r['cachedIn'] > 0), fresh=r['freshIn'], cached=r['cachedIn'])
            last = prior.get(sid)
            if cache and not is_first:
                reasons = list(cache.get('risk', []))
                if r.get('headChanged') and not (last or {}).get('headChanged'):
                    reasons.append('birth_head_drift')
                prev_total = last['freshIn'] + last['cachedIn'] if last else 0
                expected = min(prev_total, total)
                if not r['cachedIn']:
                    reasons.append('zero_read')
                if expected >= 10000 and r['cachedIn'] < expected * .8:
                    reasons.append('low_previous_prefix_reuse')
                if r['freshIn'] >= 50000:
                    reasons.append('large_fresh')
                if reasons:
                    causes.update(set(reasons))
                    alerts.append(dict(base, reasons=reasons, idleMs=cache.get('idleMs'),
                                       previousInput=prev_total, approved=r.get('approved')))
        prior[sid] = r

    recent = defaultdict(deque)
    # Compare against responses completed BEFORE birth, never against overlapping arrivals.
    for when, kind, head, sid, base in sorted(timeline, key=lambda x: (x[0], x[1])):
        queue = recent[head]
        while queue and queue[0][0] <= when - HORIZON:
            queue.popleft()
        if kind == 1:
            queue.append((when, sid, base))
            continue
        candidates = [(t, other, b) for t, other, b in queue if other != sid] if all(head) else []
        shared = [c for c in candidates if c[2]['bucket']]
        same = [c for c in shared if c[2]['bucket'] == base['bucket']]
        nearest = (same or shared or candidates)
        if base['cached']:
            result = 'read_observed'
        elif not all(head):
            result = 'missing_hashes'
        elif same:
            result = 'same_bucket_miss'
        elif shared and base['bucket']:
            result = 'different_bucket_review_load'
        elif candidates:
            result = 'similar_head_without_shared_bucket'
        else:
            result = 'no_recent_similar_head'
        if nearest:
            t, other, neighbor = nearest[-1]
            base = dict(base, neighbor=other, neighborBucket=neighbor['bucket'],
                        sameTrunk=bool(base['trunk'] and neighbor['trunk'] == base['trunk']),
                        secondsSinceNeighbor=round(when - t, 1))
        first.append(dict(base, result=result, recentSimilarSessions=len({x[1] for x in candidates})))
    return dict(windowHours=24, checkedAt=datetime.fromtimestamp(end).astimezone().isoformat(),
                groups=groups, firstTurns=first, firstResults=Counter(x['result'] for x in first),
                continuationSignals=causes, review=sorted(alerts, key=lambda a: -a['fresh']))


def update_quality(root, births, owners, end):
    rows = []
    for path in (root / 'codex-usage').glob('codex-usage-*.jsonl'):
        if path.stat().st_mtime < end - WINDOW - HORIZON:
            continue
        with path.open() as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                    if stamp(row['at']) >= end - WINDOW - HORIZON:
                        rows.append(row)
                except (ValueError, KeyError, TypeError):
                    continue
    report = quality(rows, births, owners, end)
    store(root / 'codex-cache-quality.json', report)
    return dict(firstResults=report['firstResults'], continuationSignals=report['continuationSignals'])
