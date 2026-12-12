#!/usr/bin/env python3
"""Свободная проверка (без запросов к поставщику): читает ли ПЕРВЫЙ ход новой сессии кэш, если за N минут до него
другая сессия отправила запрос с ТЕМ ЖЕ началом (instructions+tools). Если читает, ключ prompt_cache_key кэш не режет;
если нет при коротком промежутке — след в пользу ключа (или иного разделения кэша)."""
import json, glob, os, re, subprocess, hashlib, collections, datetime as dt
D = os.path.expanduser('~/.claude-local/proxy-body-dumps')
reqs = []   # (ts, session, prefix_hash)
for f in sorted(glob.glob(D + '/*.json'), key=os.path.getmtime):
    if f.endswith('.meta.json'): continue
    try: b = json.load(open(f)); m = json.load(open(f[:-5] + '.meta.json'))
    except Exception: continue
    if not str(b.get('model', '')).startswith('gpt-'): continue
    h = hashlib.sha1((b['instructions'] + json.dumps(b['tools'], sort_keys=False)).encode()).hexdigest()[:8]
    reqs.append((dt.datetime.fromisoformat(m['ts'].replace('Z', '+00:00')), m['sessionId'], h, b['model']))
reqs.sort()
out = re.sub(r'\x1b\[[0-9;]*m', '', subprocess.run(['journalctl', '--user', '-u', 'claude-max-proxy.service', '-o', 'short-iso', '--since', '2026-12-12 11:14'], capture_output=True, text=True, timeout=100).stdout)
firstturn = {}
for l in out.splitlines():
    if 'CODEX_COMPLETE' not in l: continue
    m = re.search(r'^(\S+) .*sessionId=(\S+) model=(\S+) .*?inTokens=(\d+) .*?cachedTokens=(\d+)', l)
    if m and m[2] not in firstturn: firstturn[m[2]] = (int(m[4]), int(m[5]), m[3])
firstreq = {}
for ts, s, h, mod in reqs: firstreq.setdefault(s, (ts, h, mod))
rows = []
for s, (ts, h, mod) in firstreq.items():
    if s not in firstturn or firstturn[s][0] < 15000: continue
    # Кэш предшественника успевает записаться не сразу: берём САМОГО БЛИЗКОГО из тех, что были минимум за 2 минуты до.
    prior = [t for t, s2, h2, m2 in reqs if h2 == h and s2 != s and m2 == mod and (ts - t).total_seconds() >= 120]
    gap = (ts - max(prior)).total_seconds() / 60 if prior else None
    rows.append((gap, firstturn[s][1] / firstturn[s][0], firstturn[s][0]))
def bucket(g):
    if g is None: return 'нет предшественника >=2 мин назад'
    return '2-3 мин' if g < 3 else '3-6 мин' if g < 6 else '6-15 мин' if g < 15 else '15-45 мин' if g < 45 else '>45 мин'
agg = collections.defaultdict(list)
for g, share, n in rows: agg[bucket(g)].append(share)
print('первых ходов новых сессий (вход >=15k):', len(rows))
print('%-48s %5s %12s %14s' % ('предшественник с тем же началом был…', 'n', 'медиана кэша', 'доля с нулём'))
for k in ['2-3 мин', '3-6 мин', '6-15 мин', '15-45 мин', '>45 мин', 'нет предшественника >=2 мин назад']:
    v = sorted(agg.get(k, []))
    if v: print('%-48s %5d %12.2f %13.0f%%' % (k, len(v), v[len(v) // 2], 100 * sum(1 for x in v if x == 0) / len(v)))
