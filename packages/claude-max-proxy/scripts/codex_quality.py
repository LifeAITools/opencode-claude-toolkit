"""Reconstruct cache quality from completed turns. No traffic or prompt content."""
from collections import Counter, defaultdict, deque
from datetime import datetime
import json
import os
import re
import subprocess
from pathlib import Path
from hashlib import sha256

from codex_attribution import load, store

HORIZON = 1800
WINDOW = 86400


def stamp(value):
    return datetime.fromisoformat(value).timestamp()


def bucket_check(view, name, by_hash):
    """Independently rank all admissible neighbors, including equal scores."""
    if not view:
        return dict(result='missing_snapshot')
    loads, cap, selected = view['loads'], view['cap'], view['selected']
    if not name or not name.endswith(':' + str(selected)) or not 0 <= selected < len(loads):
        return dict(result='binding_mismatch')
    def admissible(i):
        return loads[i] < cap or loads[i] == min(loads)
    def score(c):
        return (c['prefixBytes'] + int(c['exact']) + c.get('inputPrefixBytes', 0), c['affinity'], c['at'])
    all_recent = [c for c in view['candidates'] if 0 <= view['at'] - c['at'] < HORIZON * 1000]
    eligible = [c for c in all_recent if admissible(c['bucket'])]
    best = max(eligible, key=score, default=None)
    any_best = max(all_recent, key=score, default=None)
    chosen = max((c for c in eligible if c['bucket'] == selected), key=score, default=None)
    if not admissible(selected):
        result = 'load_violation'
    elif best and (not chosen or score(chosen) < score(best)):
        result = 'better_available'
    elif any_best and (not best or score(any_best) > score(best)):
        result = 'better_at_capacity'
    elif best:
        result = 'best_available'
    else:
        result = 'no_recent_bucket'
    def detail(c):
        if not c:
            return None
        return dict(bucket=c['bucket'], inputPrefixBytes=c.get('inputPrefixBytes'), wirePrefixBytes=c.get('wirePrefixBytes'), prefixBytes=c['prefixBytes'], exact=c['exact'],
                    neighbor=by_hash.get(c['id']), affinity=c['affinity'],
                    ageMs=view['at'] - c['at'])
    return dict(result=result, selected=selected, loads=loads, cap=cap,
                chosen=detail(chosen), bestAllowed=detail(best), bestOverall=detail(any_best))


def packer_checks(root, report, births, owners):
    first = {b['sessionId']: b for b in report['firstTurns']}
    folder = root.parent / '.dsh' / 'head-prints' / 'packer'
    for path in sorted(folder.glob('packer-decisions-*.jsonl')):
        if path.stat().st_mtime < min((stamp(b['at']) for b in first.values()), default=0) - WINDOW:
            continue
        with path.open() as stream:
            for line in stream:
                try:
                    r = json.loads(line)
                    sid = r.get('session')
                    if sid not in first or r.get('mode') != 'apply' or r.get('kind') != 'decision':
                        continue
                    b = first[sid]
                    if r['time'] > births['sessions'][sid] or 'packer' in b:
                        continue
                    pick = r.get('best') or {}
                    candidates = r.get('candidates') or []
                    other = pick.get('session')
                    selected = pick.get('sharedBytes', 0) + pick.get('partialBytes', 0)
                    maximum = max((c['sharedBytes'] + c.get('partialBytes', 0) for c in candidates), default=None)
                    outcome = 'no_comparison'
                    if maximum is not None and other:
                        outcome = 'best_logged' if selected >= maximum else 'longer_logged'
                    b['packer'] = dict(result=outcome, outcome=r['outcome'], neighbor=other,
                        neighborKind=owners.get(other, {}).get('kind', 'unknown'),
                        neighborBucket=births.get('names', {}).get(other), sharedBytes=selected,
                        headBytes=pick.get('headBytes'), maxLoggedBytes=maximum, candidates=len(candidates))
                except (KeyError, ValueError, TypeError, AttributeError):
                    continue
    report['packerResults'] = Counter(b.get('packer', {}).get('result', 'missing') for b in first.values())


def quality(rows, births, owners, end):
    names = births.get('names', {})
    sessions = births.get('sessions', {})
    by_hash = {sha256(sid.encode()).hexdigest()[:32]: sid for sid in sessions}
    groups = defaultdict(Counter)
    causes = Counter()
    byte_checks = Counter()
    latest_bytes = {}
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
                if arm == 'shared':
                    base['bucketCheck'] = bucket_check(r.get('placement'), base['bucket'], by_hash)
                timeline.append((born, 0, head, sid, base))
            if cache:
                phase = 'first' if is_first else 'continuation'
                group = groups['/'.join((r['model'], kind, arm, phase))]
                group.update(turns=1, hits=int(r['cachedIn'] > 0), fresh=r['freshIn'], cached=r['cachedIn'])
            last = prior.get(sid)
            if cache and not is_first:
                if cache.get('phase'):
                    match = cache.get('match')
                    byte_checks['compared' if match else 'snapshot_unavailable'] += 1
                    if match:
                        latest_bytes[sid] = dict(at=r['at'], kind=kind, model=r['model'], phase=cache['phase'],
                            predictedFresh=cache.get('predictedFresh'), cached=r['cachedIn'], fresh=r['freshIn'], **match)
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
    for group in groups.values():
        group['readPct'] = round(100 * group['cached'] / (group['cached'] + group['fresh']), 2)
    bucket_results = Counter(b['bucketCheck']['result'] for b in first if 'bucketCheck' in b)
    return dict(byteChecks=byte_checks, latestBytes=latest_bytes, bucketResults=bucket_results, windowHours=24, checkedAt=datetime.fromtimestamp(end).astimezone().isoformat(),
                groups=groups, firstTurns=first, firstResults=Counter(x['result'] for x in first),
                continuationSignals=causes, review=sorted(alerts, key=lambda a: -a['fresh']))


def compare_roots(root, before, after):
    if not before or not after:
        return None
    for ref in (before, after):
        name = ref.get('file') or ''
        if not re.fullmatch(r'proxy-no-port-\d+-\d+', name) or not (root / 'proxy-body-dumps' / (name + '.json')).is_file():
            return None
    try:
        run = subprocess.run([Path.home() / '.local/bin/bun', Path(__file__).with_name('compare-root-prefix.ts')],
            input=json.dumps([before, after]), text=True, capture_output=True, timeout=4, check=True,
            env={**os.environ, 'CLAUDE_MAX_PROXY_CAPTURE_DIR': str(root / 'proxy-body-dumps')})
        return json.loads(run.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def previous_roots(root, report, rows, births, owners):
    # Compare even expired or differently routed predecessors. Never refresh their TTL.
    targets = {b['sessionId']: b for b in report['firstTurns'] if b['kind'] == 'root'}
    if not targets:
        return
    saved = {b['sessionId']: b.get('previousRoot') for b in
             load(root / 'codex-cache-quality.json', {}).get('firstTurns', [])}
    history = defaultdict(list)
    for row in sorted(rows, key=lambda x: x['at']):
        sid = row['sessionId']
        owner = owners.get(sid, {})
        binding = owner.get('binding') or owner.get('projectBindingHint')
        if not binding or owner.get('kind') != 'root' or not (row['freshIn'] + row['cachedIn']):
            continue
        target = targets.get(sid)
        if target and target['at'] == row['at']:
            born = births['sessions'][sid] / 1000
            prev = next((p for p in reversed(history[binding])
                         if p['sessionId'] != sid and stamp(p['at']) < born), None)
            old = saved.get(sid) or {}
            if prev:
                a, b = prev.get('cache') or {}, row.get('cache') or {}
                meta = dict(sessionId=prev['sessionId'], at=prev['at'], model=prev['model'],
                            idleSeconds=round(born - stamp(prev['at']), 1),
                            sameModel=prev['model'] == row['model'],
                            sameAccount=(a['accountHash'] == b['accountHash']
                                         if a.get('accountHash') and b.get('accountHash') else None))
                if old.get('at') == prev['at'] and old.get('sessionId') == prev['sessionId']:
                    meta['bytes'] = old.get('bytes')
                if not meta.get('bytes'):
                    meta['bytes'] = compare_roots(root, a.get('snapshot'), b.get('snapshot'))
                target['previousRoot'] = meta
            elif old:
                target['previousRoot'] = old
        history[binding].append(row)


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
    packer_checks(root, report, births, owners)
    previous_roots(root, report, rows, births, owners)
    store(root / 'codex-cache-quality.json', report)
    return dict(byteChecks=report['byteChecks'], bucketResults=report['bucketResults'], packerResults=report['packerResults'], firstResults=report['firstResults'], continuationSignals=report['continuationSignals'])
