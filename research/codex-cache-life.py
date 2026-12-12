#!/usr/bin/env python3
"""Срок жизни кэша OpenAI по настоящим ходам: пауза между соседними ходами ОДНОЙ сессии и доля кэша на ходе после неё.
Только чтение журнала прокси; запросов к поставщику нет. NULL/нулевой вход в расчёт не берём (рельс null-is-not-zero)."""
import re, subprocess, collections, datetime as dt, statistics as st, sys
since = sys.argv[1] if len(sys.argv) > 1 else '2026-12-12 11:14'
out = re.sub(r'\x1b\[[0-9;]*m', '', subprocess.run(['journalctl', '--user', '-u', 'claude-max-proxy.service', '-o', 'short-iso', '--since', since], capture_output=True, text=True, timeout=120).stdout)
seq = collections.defaultdict(list)
for l in out.splitlines():
    if 'CODEX_COMPLETE' not in l: continue
    m = re.search(r'^(\S+) .*sessionId=(\S+) model=(\S+) .*?durationMs=(\d+) .*?inTokens=(\d+) outTokens=\d+ cachedTokens=(\d+)', l)
    if not m: continue
    seq[m[2]].append((dt.datetime.fromisoformat(m[1]), m[3], int(m[4]), int(m[5]), int(m[6])))
rows = []   # (пауза мин, доля кэша на ходе после паузы, вход, модель)
for s, v in seq.items():
    v.sort()
    for (t1, m1, d1, i1, c1), (t2, m2, d2, i2, c2) in zip(v, v[1:]):
        if m1 != m2 or i2 < 20000 or i1 < 20000: continue
        gap = (t2 - t1).total_seconds() / 60 - d1 / 60000      # от КОНЦА ответа первого хода до начала второго
        if gap < 0: continue
        rows.append((gap, c2 / i2, i2, m2, c1 / i1))
print('соседних ходов одной сессии (вход >=20k у обоих):', len(rows), '; из журнала с', since)
edges = [0, 1, 2, 3, 5, 7, 10, 15, 20, 30, 45, 60, 120, 1e9]
print('\n%-14s %5s %14s %14s %14s' % ('пауза, мин', 'n', 'кэш медиана', 'доля полных>90%', 'доля нулей'))
for lo, hi in zip(edges, edges[1:]):
    v = [r for r in rows if lo <= r[0] < hi]
    if not v: continue
    sh = sorted(r[1] for r in v)
    print('%-14s %5d %14.3f %13.0f%% %13.0f%%' % ('%g–%s' % (lo, 'inf' if hi > 1e8 else '%g' % hi), len(v), sh[len(sh)//2], 100*sum(1 for x in sh if x > .9)/len(sh), 100*sum(1 for x in sh if x == 0)/len(sh)))
# самое длинное, после чего кэш ещё читался полностью
full = [r for r in rows if r[1] > .9]
print('\nсамая длинная пауза с полным чтением (>90%%): %.1f мин' % max(r[0] for r in full) if full else 'нет')
zero = [r for r in rows if r[1] == 0]
print('самая короткая пауза с нулём из кэша: %.1f мин' % min(r[0] for r in zero) if zero else 'нулей нет')
