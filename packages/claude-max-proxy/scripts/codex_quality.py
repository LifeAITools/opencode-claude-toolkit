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
from codex_reuse import assess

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
    # Armed grants pin one route. New receipts include the full pool's
    # projected load, old receipts only carry the trailing minute.
    pressure = view.get('pressure') or []
    projected = [p['projected'] for p in pressure] if len(pressure) == len(loads) else []
    def admissible(i):
        if view.get('reserved'):
            return i == selected
        if projected:
            return projected[i] <= cap or projected[i] == min(projected)
        return loads[i] < cap or loads[i] == min(loads)
    def score(c):
        if 'ageBand' in c:
            # v3 ranks complete messages. Instruction bytes must never
            # outweigh a longer message prefix, even for an exact role.
            age = view['at'] - c['at']
            n = c.get('inputPrefixBytes', 0)
            band = (2 if age < 60000 else 1 if age < 300000 else 0) if n else 0
            return (n, c['affinity'], band, int(c.get('sameInstructions', False)), c['at'])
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
                pressure=pressure, reserved=bool(view.get('reserved')),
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
                    counter=r.get('cacheCounter'), at=r['at'], cached=r['cachedIn'], fresh=r['freshIn'], total=total,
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
                change = break_facts(cache.get('match'))
                if change and (change['changed'] or not change['identicalHistory']):
                    reasons.append('snapshot_changed')
                if r.get('cacheCounter') in ('missing','invalid'):
                    reasons.append('counter_unavailable')
                elif not r['cachedIn']:
                    reasons.append('zero_read')
                if r.get('cacheCounter') not in ('missing','invalid') and expected >= 10000 and r['cachedIn'] < expected * .8:
                    reasons.append('low_previous_prefix_reuse')
                if r['freshIn'] >= 50000:
                    reasons.append('large_fresh')
                if reasons:
                    causes.update(set(reasons))
                    alerts.append(dict(base, reasons=reasons, idleMs=cache.get('idleMs'),
                                       previousInput=prev_total, change=change, approved=r.get('approved')))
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
        if base.get('counter') in ('missing','invalid'):
            result = 'counter_unavailable'
        elif base['cached']:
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



def break_facts(match):
    """What changed locally, independently of any provider cache counter."""
    if not match:
        return None
    changed = [key[4:].lower() for key in ('sameKey', 'sameTools', 'sameInstructions', 'sameReasoning', 'sameChoice')
               if match.get(key) is False]
    old, new, common = (match.get(k) for k in ('oldInputBytes', 'inputBytes', 'inputPrefixBytes'))
    if not all(type(v) is int and v >= 0 for v in (old, new, common)) or common > min(old, new):
        return None
    return dict(changed=changed, prefixBytes=common, replacedBytes=min(old, new) - common,
                removedBytes=max(0, old-new), growthBytes=max(0, new-old),
                identicalHistory=old == common, sharedMessages=match.get('sharedMessageBytes'))


def warm_tail(root, prior, match):
    """Diagnostic only. A matching string must NEVER grant a guard bypass."""
    snapshot = (prior.get('cache') or {}).get('snapshot') or {}
    name = snapshot.get('file') or ''
    if not re.fullmatch(r'proxy-no-port-\d+-\d+', name):
        return False
    try:
        # Only inspect a blocked history change. Release the raw bytes before
        # publishing, and refuse a rotated slot or an unrelated earlier step.
        path = root / 'proxy-body-dumps' / (name + '.json')
        if path.is_symlink() or path.stat().st_size > 16 * 1024 * 1024:
            return False
        body = path.read_bytes()
        if sha256(body).hexdigest() != snapshot.get('sha256'):
            return False
        inputs = json.loads(body)['input']
        marker = dict(type='message', role='user', content=[dict(type='input_text',
                      text='keepalive: прогрев префикса, отвечать не нужно')])
        if not inputs or inputs[-1] != marker:
            return False
        # The previous real payload ends BEFORE the added comma and marker.
        # A partial match in an older message is not a keepalive-only change.
        tail = json.dumps(marker, ensure_ascii=False, separators=(',', ':')).encode()
        return (match['oldInputBytes'] == prior['cache']['inputBytes'] and
                0 < match['oldInputBytes'] - match['inputPrefixBytes'] <= len(tail))
    except (OSError, KeyError, TypeError, ValueError, RecursionError):
        return False


def startup_receipts(root, report, rows, end):
    # The latest same-model session may not be the winner. Bind the comparison
    # to BOTH hashes from the actual placement record. Do not copy prompts,
    # account IDs or credentials into the minute report. Keep verified counts
    # across rotation of the bounded body dump directory.
    old = {(v['sessionId'], v['at']): v for v in
           load(root / 'codex-cache-quality.json', {}).get('firstTurns', [])}
    by_time = {(r['sessionId'], r['at']): r for r in rows}
    by_digest = {}
    for r in rows:
        snap = (r.get('cache') or {}).get('snapshot') or {}
        if snap.get('sha256'):
            by_digest[(sha256(r['sessionId'].encode()).hexdigest()[:32], snap['sha256'])] = r
    outcomes = Counter()
    for b in report['firstTurns']:
        key = b['sessionId'], b['at']
        r = by_time[key]
        forecast = r.get('forecast') or {}
        placement = r.get('placement') or {}
        selected = placement.get('winner') or {}
        neighbour = placement.get('neighbour') or {}
        before = by_digest.get((selected.get('id'), selected.get('sha256')))
        snapshot = (r.get('cache') or {}).get('snapshot') or {}
        measured = r.get('cacheCounter') == 'reported'
        actual = r['cachedIn'] if measured else None
        predicted = forecast.get('read')
        result = ('unknown' if not measured else 'hit' if actual else
                  'miss_with_overlap' if forecast.get('messageBytes') else 'cold')
        outcomes[result] += 1
        detail = dict(result=result, approved=r.get('approved'), counter=r.get('cacheCounter'),
                      reportedRead=actual, predictedRead=predicted, medianRead=forecast.get('median'),
                      delta=actual-predicted if measured and isinstance(predicted, int) else None,
                      fullMessageBytes=forecast.get('messageBytes'), ageMs=forecast.get('ageMs'),
                      toolsEqual=neighbour.get('sameTools'), instructionsEqual=neighbour.get('sameInstructions'))
        b['startup'] = detail
        if before and before['at'] < r['at']:
            detail['selectedSession'] = before['sessionId']
            detail['sameAccount'] = bool((r.get('cache') or {}).get('accountHash')) and (
                r['cache']['accountHash'] == before['cache'].get('accountHash'))
        if selected.get('sha256') and snapshot.get('sha256'):
            pair = [selected['sha256'], snapshot['sha256']]
            detail['pair'] = pair
            prior = old.get(key, {}).get('startup') or {}
            check = prior.get('verified') if prior.get('pair') == pair else None
            if not check and 'selectedSession' in detail:
                check = compare_roots(root, before['cache']['snapshot'], snapshot)
            if check:
                detail['verified'] = check
    report['startupResults'] = outcomes
    # Blocked attempts never have usage. Show their byte delta separately,
    # never as a provider miss, even when a later retry succeeds.
    previous = load(root / 'codex-cache-quality.json', {}).get('blockedChanges', [])
    verified_tails = {(item['sessionId'], item['at']) for item in previous if item.get('keepaliveTail')}
    blocked = []
    history = defaultdict(list)
    for entry in sorted(rows, key=lambda x: x['at']):
        history[entry['sessionId']].append(entry)
    path = root / 'codex-cold-decisions.jsonl'
    if path.exists():
        with path.open() as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                    if row['decision'] != 'blocked' or not end-WINDOW <= stamp(row['at']) < end:
                        continue
                    change = break_facts(row.get('match'))
                    if change:
                        key = row['sessionId'], row['at']
                        prior = next((v for v in reversed(history[key[0]]) if v['at'] < key[1]), None)
                        if key in verified_tails or (prior and not change['identicalHistory'] and
                                                     warm_tail(root, prior, row['match'])):
                            change['keepaliveTail'] = True
                            # This estimate has no authority over requests or warm leases.
                            # Only the proxy can revalidate a fresh, real dispatch.
                            forecast = assess(history[key[0]], row, HORIZON)
                            if forecast:
                                change['reuseAtStop'] = forecast
                        blocked.append(dict(sessionId=row['sessionId'], at=row['at'],
                                            reason=row.get('reason'), **change))
                except (ValueError, KeyError, TypeError, AttributeError):
                    continue
    report['blockedChanges'] = blocked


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
    startup_receipts(root, report, rows, end)
    store(root / 'codex-cache-quality.json', report)
    return dict(startupResults=report['startupResults'], blockedChanges=len(report['blockedChanges']), byteChecks=report['byteChecks'], bucketResults=report['bucketResults'], packerResults=report['packerResults'], firstResults=report['firstResults'], continuationSignals=report['continuationSignals'])
