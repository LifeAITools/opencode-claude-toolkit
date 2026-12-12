#!/usr/bin/env python3
"""Где у запросов ОДНОЙ профессии (одинаковые instructions) первое расхождение, и что в нём. Только чтение сохранённого."""
import json, glob, os, hashlib, collections, itertools, random
D = os.path.expanduser('~/.claude-local/proxy-body-dumps')
first = {}
for f in sorted(glob.glob(D + '/*.json'), key=os.path.getmtime):
    if f.endswith('.meta.json'): continue
    try: b = json.load(open(f)); m = json.load(open(f[:-5] + '.meta.json'))
    except Exception: continue
    if str(b.get('model', '')).startswith('gpt-') and m['sessionId'] not in first: first[m['sessionId']] = b
def txt(it):
    c = it.get('content')
    if isinstance(c, list): c = ' '.join(x.get('text', '') for x in c if isinstance(x, dict))
    return c or ''
prof = collections.defaultdict(list)
for s, b in first.items(): prof[hashlib.sha1(b['instructions'].encode()).hexdigest()[:8]].append((s, b))
print('профессий(по instructions):', {k: len(v) for k, v in prof.items()})
# 1) что стоит в начале input у разных сессий: роль, начало, длина первых элементов
print('\n── первые 4 элемента input у трёх сессий одной профессии')
k = max(prof, key=lambda x: len(prof[x]))
for s, b in prof[k][:3]:
    print(' сессия', s[:8], 'элементов', len(b['input']))
    for it in b['input'][:4]: print('   ', it.get('type') or it.get('role'), it.get('role'), len(txt(it)), repr(txt(it)[:90]))
# 2) порядок «tools → instructions → input» и «instructions → tools → input»: общее начало пар одной профессии
def ser(b, order):
    d = {'instructions': b['instructions'], 'tools': b['tools'], 'input': b['input']}
    return json.dumps([d[o] for o in order], ensure_ascii=False)
def common(a, c):
    n = min(len(a), len(c)); i = 0
    while i < n and a[i] == c[i]: i += 1
    return i
random.seed(2)
for order in (('instructions', 'tools', 'input'), ('tools', 'instructions', 'input')):
    vals = []
    for kk, v in prof.items():
        if len(v) < 2: continue
        for (s1, b1), (s2, b2) in random.sample(list(itertools.combinations(v, 2)), min(40, len(v) * (len(v) - 1) // 2)):
            a, c = ser(b1, order), ser(b2, order); i = common(a, c)
            vals.append((i, min(len(a), len(c))))
    vals.sort()
    print('\nпорядок', order, ': пар', len(vals), ' общее начало знаков: медиана %d, p10 %d, p90 %d; доля от короткого: медиана %.2f' % (vals[len(vals)//2][0], vals[len(vals)//10][0], vals[len(vals)*9//10][0], sorted(x[0]/x[1] for x in vals)[len(vals)//2]))
# 3) где у пар одной профессии первое расхождение (по какому полю)
cnt = collections.Counter()
for kk, v in prof.items():
    for (s1, b1), (s2, b2) in itertools.combinations(v[:12], 2):
        for fld in ('instructions', 'tools', 'input'):
            if json.dumps(b1[fld], sort_keys=False) != json.dumps(b2[fld], sort_keys=False): cnt[fld] += 1; break
        else: cnt['всё совпало'] += 1
print('\nпервое расходящееся поле у пар одной профессии:', dict(cnt))
# 4) tools: чем отличаются два набора
sets = {}
for s, b in first.items(): sets.setdefault(hashlib.sha1(json.dumps(b['tools']).encode()).hexdigest()[:8], b['tools'])
names = {h: [t.get('name') or t.get('function', {}).get('name') for t in tl] for h, tl in sets.items()}
hs = list(names)
if len(hs) == 2:
    a, c = set(names[hs[0]]), set(names[hs[1]])
    print('\ntools: набор', hs[0], len(a), 'имён; набор', hs[1], len(c), 'имён; общих', len(a & c), '; только в первом:', sorted(a - c)[:12], '; только во втором:', sorted(c - a)[:20])
    print('порядок общих имён одинаков:', [n for n in names[hs[0]] if n in c] == [n for n in names[hs[1]] if n in a])
