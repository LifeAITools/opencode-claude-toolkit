"""Passive Codex cache monitor. No network, prompts, credentials or provider requests."""
from codex_attribution import enrich, explain
import hashlib
import json
import os
import re
import subprocess
import time
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

ROOT = Path.home() / '.claude-local'
START = datetime.fromisoformat('2026-12-14T00:00:00+02:00').timestamp()
DEPLOY = datetime.fromisoformat('2026-12-14T09:45:06+02:00').timestamp()
LIMIT = 50_000


def classify(fresh, cached):
    if fresh >= LIMIT or (fresh + cached >= LIMIT and fresh > cached):
        return 'cold' if cached == 0 else 'partial'
    return None


def local(t):
    return datetime.fromtimestamp(t).astimezone().isoformat(timespec='milliseconds')


def journal(start, end):
    cmd = ['journalctl', '--user', '-u', 'claude-max-proxy.service', '-o', 'short-unix',
           '--no-pager', '--since', '@' + str(int(start)), '--until', '@' + str(int(end)),
           '--grep', 'CODEX_COMPLETE']
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=45)
    if result.returncode and (result.returncode != 1 or result.stderr.strip()):
        raise RuntimeError('journalctl failed: ' + result.stderr[:160])
    for line in result.stdout.splitlines():
        if 'CODEX_COMPLETE' not in line:
            continue
        fields = dict(re.findall(r'(\w+)=(\S+)', line))
        cached = int(fields['cachedTokens'])
        yield float(line.split()[0]), fields.get('sessionId'), fields['model'], int(fields['inTokens']) - cached, cached


def decisions(root, start, end):
    path = root / 'codex-cold-decisions.jsonl'
    reasons = Counter()
    sessions = set()
    approved = 0
    if path.exists():
        with path.open() as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                    if not start <= datetime.fromisoformat(row['at']).timestamp() < end:
                        continue
                    if row['decision'] == 'blocked':
                        reasons[row['reason']] += 1
                        sessions.add(row['sessionId'])
                    elif row['decision'] == 'approved':
                        approved += 1
                except (ValueError, KeyError, TypeError):
                    continue
    return dict(blockedRequests=sum(reasons.values()), blockedSessions=len(sessions),
                approvedRequests=approved, blockReasons=dict(reasons))


def monitor(root, end, read_journal=journal):
    report = root / 'codex-cold-report.json'
    cases = root / 'codex-cold-cases.jsonl'
    previous = json.loads(report.read_text()) if report.exists() else {}
    start = max(START, previous.get('untilEpoch', START) - 180)
    births = json.loads((root / 'codex-sessions.json').read_text())
    rows = defaultdict(list)
    malformed = 0
    paths = list((root / 'codex-usage').glob('codex-usage-*.jsonl'))
    if not paths:
        raise RuntimeError('Missing Codex usage ledger')
    for path in paths:
        if path.stat().st_mtime < start:
            continue
        with path.open() as stream:
            for line in stream:
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                    at = datetime.fromisoformat(row['at']).timestamp()
                    if start <= at < end:
                        key = (row['sessionId'], row['model'], row['freshIn'], row['cachedIn'])
                        rows[key].append((at, row))
                except (ValueError, KeyError, TypeError):
                    malformed += 1
    events = []
    missing = 0
    errors = []
    try:
        for at, sid, model, fresh, cached in read_journal(start, end):
            matches = rows.get((sid, model, fresh, cached), [])
            pair = next((p for p in matches if abs(p[0] - at) <= 2), None)
            if pair:
                matches.remove(pair)
                events.append((*pair, 'both'))
            elif at >= start + 2:
                missing += 1
                events.append((at, dict(at=local(at), sessionId=sid, model=model, freshIn=fresh, cachedIn=cached), 'journal'))
    except (OSError, RuntimeError, KeyError, ValueError, subprocess.TimeoutExpired) as exc:
        errors.append(str(exc)[:180])
    unmatched = sum(map(len, rows.values()))
    events.extend((at, row, 'ledger') for group in rows.values() for at, row in group)
    seen = set()
    cases.touch(mode=0o600, exist_ok=True)
    for line in cases.read_text().splitlines():
        if line.strip():
            seen.add(json.loads(line)['id'])
    owners = enrich(root, cases, births, events)
    added = 0
    with cases.open('a') as output:
        for at, row, source in sorted(events, key=lambda x: x[0]):
            fresh, cached = row['freshIn'], row['cachedIn']
            kind = classify(fresh, cached)
            if not kind:
                continue
            sid = row['sessionId']
            identity = json.dumps([round(at, 3), sid, row['model'], fresh, cached])
            key = hashlib.sha256(identity.encode()).hexdigest()[:24]
            if key in seen:
                continue
            item = dict(id=key, at=local(at), afterDeploy=at >= DEPLOY, kind=kind, source=source,
                        sessionId=sid, model=row['model'], freshIn=fresh, cachedIn=cached,
                        cacheArm=row.get('cacheArm') or births.get('arms', {}).get(sid),
                        name=births.get('names', {}).get(sid), trunk=births.get('heads', {}).get(sid, {}).get('trunk'),
                        toolsHash=row.get('toolsHash'), instrHash=row.get('instrHash'))
            item['owner'] = owners.get(sid)
            item.update(explain(row, None, births.get('sessions', {}).get(sid)))
            output.write(json.dumps(item) + '\n')
            seen.add(key)
            added += 1
            print(f"CODEX_LARGE_FRESH id={key} at={item['at']} model={item['model']} kind={kind} fresh={fresh} cached={cached}")
        output.flush()
        os.fsync(output.fileno())
    if added:
        enrich(root, cases, births, events)
    if malformed or missing or unmatched or errors:
        print(f'CODEX_METER_GAP malformed={malformed} journalOnly={missing} ledgerOnly={unmatched} errors={errors}')
    summary = dict(checkedAt=local(time.time()), since=local(start), untilEpoch=end if not errors else start,
                   guard=decisions(root, start, end),
                   agentKinds=dict(Counter(owners.get(r['sessionId'], {}).get('kind', 'unknown') for _, r, _ in events)),
                   threshold=LIMIT, responses=len(events), newCases=added, totalCases=len(seen),
                   malformed=malformed, journalOnly=missing, ledgerOnly=unmatched, errors=errors,
                   maxFresh=max((r['freshIn'] for _, r, _ in events), default=None))
    try:
        from codex_quality import update_quality
        summary['quality'] = update_quality(root, births, owners, end)
    except Exception as exc:
        summary['quality'] = dict(error=type(exc).__name__)
        print(f'CODEX_QUALITY_ERROR {type(exc).__name__}')
    tmp = report.with_suffix('.tmp')
    tmp.write_text(json.dumps(summary, indent=2) + '\n')
    tmp.replace(report)
    if errors:
        raise RuntimeError('journal cross-check incomplete')


if __name__ == '__main__':
    os.umask(0o077)
    monitor(ROOT, int(time.time()) - 5)
