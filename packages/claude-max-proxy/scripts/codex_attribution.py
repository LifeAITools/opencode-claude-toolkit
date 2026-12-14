"""Resolve Codex session ownership from DSH headers only, including archived children."""
import json
import subprocess
from datetime import datetime
from pathlib import Path


def load(path, fallback):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return fallback


def store(path, value):
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(value, ensure_ascii=False))
    tmp.chmod(0o600)
    tmp.replace(path)


def header(path):
    # The first line is the session header. Never load a conversation into the report.
    try:
        with subprocess.Popen(['zstd', '-dc', '--', str(path)], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as reader:
            try:
                row = json.loads(reader.stdout.readline(16384))
            finally:
                reader.terminate()
        if row.get('type') == 'session' and row.get('id') == path.parent.name:
            return row
    except (OSError, ValueError, AttributeError):
        pass
    return {}


def owners(root, sessions):
    dest = root / 'codex-session-owners.json'
    known = load(dest, {})
    dsh = root.parent / '.dsh'
    unresolved = {s for s in sessions if s and s not in known}
    if not unresolved or not (dsh / 'sessions').is_dir():
        return known
    fleet = load(dsh / 'fleet-sessions.json', {})
    bindings = {r.get('sessionId'): binding for binding, r in fleet.items() if isinstance(r, dict)}
    projects = {}
    for agent in load(dsh / 'fleet-agents.json', {}).get('agents', []):
        if agent.get('cwd') and agent.get('binding'):
            projects.setdefault(agent['cwd'], set()).add(agent['binding'])
    paths = {p.name: p for p in (dsh / 'sessions').glob('*/*') if p.is_dir()}

    def resolve(sid, depth=0):
        if sid in known:
            return known[sid]
        if sid not in paths or depth > 12:
            return {}
        info = header(paths[sid] / 'session.v4.jsonl.zstd')
        if not info:
            return {}
        parent = info.get('parentSession')
        child = info.get('origin') == 'subagent' or (info.get('delegationDepth') or 0) > 0
        ancestor = resolve(parent, depth + 1) if child and parent else {}
        cwd = info.get('cwd')
        options = projects.get(cwd, set())
        binding = bindings.get(sid) or ancestor.get('binding')
        entry = dict(kind='child' if child else 'root', parentSession=parent,
                     profession=info.get('agentPreset'), project=cwd, binding=binding,
                     projectBindingHint=next(iter(options)) if len(options) == 1 and not binding else None)
        known[sid] = entry
        return entry

    for sid in unresolved:
        resolve(sid)
    store(dest, known)
    return known


def explain(row, prev, born):
    cache = row.get('cache') or {}
    reasons = list(cache.get('risk') or [])
    at = datetime.fromisoformat(row['at']).timestamp()
    idle = cache.get('idleMs')
    if prev:
        idle = round((at - datetime.fromisoformat(prev['at']).timestamp()) * 1000)
        for key, reason in [('model', 'model_changed'), ('toolsHash', 'tools_changed'), ('instrHash', 'instructions_changed')]:
            if row.get(key) and prev.get(key) and row[key] != prev[key]:
                reasons.append(reason)
        if (cache.get('idleMs') if cache.get('idleMs') is not None else idle) >= 1800000:
            reasons.append('idle')
    elif born and 0 <= at - born / 1000 < 120 and not reasons:
        reasons.append('possible_first_turn')
    return dict(possibleCauses=list(dict.fromkeys(reasons)) or ['unknown'], idleMs=idle,
                approved=row.get('approved'), predictedFresh=cache.get('predictedFresh'),
                headChanged=row.get('headChanged'))


def enrich(root, cases, births, events):
    existing = [json.loads(line) for line in cases.read_text().splitlines() if line.strip()]
    blocked = set()
    decisions = root / 'codex-cold-decisions.jsonl'
    if decisions.exists():
        with decisions.open() as stream:
            for line in stream:
                try:
                    blocked.add(json.loads(line)['sessionId'])
                except (ValueError, KeyError, TypeError):
                    continue
    index = owners(root, blocked | set(births.get('sessions', {})) | {r['sessionId'] for r in existing}
                   | {row['sessionId'] for _, row, _ in events})
    if not existing:
        return index
    # Backfill evidence for old cases separately, preserving the original append-only records.
    dest = root / 'codex-cold-analysis.json'
    analysis = load(dest, {})
    pending = {c['sessionId'] for c in existing if c['id'] not in analysis or not analysis[c['id']].get('owner')}
    if pending:
        rows = {sid: [] for sid in pending}
        for path in (root / 'codex-usage').glob('codex-usage-*.jsonl'):
            with path.open() as stream:
                for line in stream:
                    try:
                        r = json.loads(line)
                        if r['sessionId'] in pending:
                            rows[r['sessionId']].append((datetime.fromisoformat(r['at']).timestamp(), r))
                    except (ValueError, KeyError, TypeError):
                        continue
        for c in existing:
            sid = c['sessionId']
            if sid not in pending:
                continue
            at = datetime.fromisoformat(c['at']).timestamp()
            prior = sorted(((t, r) for t, r in rows[sid] if t <= at), key=lambda x: x[0])
            actual = prior.pop()[1] if prior and prior[-1][0] == at else c
            detail = explain(actual, prior[-1][1] if prior else None, births.get('sessions', {}).get(sid))
            analysis[c['id']] = dict(owner=index.get(sid), **detail)
        store(dest, analysis)
    return index
