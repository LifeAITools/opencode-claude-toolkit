"""Read-only report on ordinary Codex responses. Local time; no requests or prompt text."""
from collections import defaultdict
from datetime import datetime
import argparse
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--since', default='2026-12-14T09:45:06+02:00')
args = parser.parse_args()
since = datetime.fromisoformat(args.since).timestamp()
root = Path.home() / '.claude-local'
registry = json.loads((root / 'codex-sessions.json').read_text())
names = registry.get('names', {})
heads = registry.get('heads', {})
rows = []
skipped = 0
for path in (root / 'codex-usage').glob('codex-usage-*.jsonl'):
    if path.stat().st_mtime < since:
        continue
    with path.open() as stream:
        for line in stream:
            if not line.strip():
                continue
            try:
                row = json.loads(line)
                at = datetime.fromisoformat(row['at']).timestamp()
                if at >= since and row.get('sessionId'):
                    rows.append((at, row))
            except (ValueError, KeyError, TypeError):
                skipped += 1
groups = defaultdict(list)
seen = set()
latest = {}
for at, row in sorted(rows, key=lambda x: x[0]):
    session = row['sessionId']
    born = registry['sessions'].get(session, 0) / 1000
    arm = row.get('cacheArm', 'unknown')
    name = names.get(session)
    first = born >= since and session not in seen
    seen.add(session)
    cached = row['cachedIn']
    total = cached + row['freshIn']
    groups[('first' if first else 'continuation', arm)].append((cached, total))
    if arm == 'shared' and name:
        key = (name, row.get('toolsHash'), row.get('instrHash'))
        if first:
            prior = latest.get(key)
            near = prior is not None and 0 <= born - prior < 300
            print(datetime.fromtimestamp(at).isoformat(timespec='seconds'), name,
                  'trunk', bool(heads.get(session, {}).get('trunk')),
                  'prior_same_bucket_and_hashes_5m', near, 'cached/total', cached, total)
        latest[key] = at
for group, values in sorted(groups.items()):
    print(*group, 'hits/turns', sum(c > 0 for c, _ in values), len(values),
          'cached/total', sum(c for c, _ in values), sum(t for _, t in values))
print('responses', len(rows), 'malformed', skipped)
