#!/usr/bin/env python3
"""Сравнение префикса запросов к Codex между сессиями: где расходятся и что в расходящемся.
Только чтение сохранённых тел (~/.claude-local/proxy-body-dumps); к поставщику ничего не шлёт.
Префикс у OpenAI = instructions + tools + начало input в порядке отправки; кэш читается по совпадающему началу."""
import json, glob, os, sys, collections, hashlib, difflib

D = os.path.expanduser('~/.claude-local/proxy-body-dumps')
LIMIT = int(sys.argv[1]) if len(sys.argv) > 1 else 1500
out = []
for f in sorted(glob.glob(D + '/*.json'), key=os.path.getmtime)[-LIMIT:]:
    if f.endswith('.meta.json'): continue
    try:
        b = json.load(open(f)); m = json.load(open(f[:-5] + '.meta.json'))
    except Exception:
        continue
    if not str(b.get('model', '')).startswith('gpt-'): continue
    out.append((m.get('ts'), m.get('sessionId'), b))

# по одному (последнему) запросу на сессию: «рождение» сессии отличается от середины, поэтому берём ПЕРВЫЙ
first = {}
for ts, sid, b in out:
    first.setdefault(sid, (ts, b))
print(f'запросов {len(out)}, сессий {len(first)}')

def prefix_text(b):
    return json.dumps({'instructions': b.get('instructions'), 'tools': b.get('tools')}, sort_keys=False, ensure_ascii=False)

# 1) instructions и tools — одинаковы ли между сессиями
ins = collections.Counter(hashlib.sha1((b.get('instructions') or '').encode()).hexdigest()[:8] for _, b in first.values())
tls = collections.Counter(hashlib.sha1(json.dumps(b.get('tools'), sort_keys=False).encode()).hexdigest()[:8] for _, b in first.values())
print('\nразных instructions:', len(ins), ' топ:', ins.most_common(4))
print('разных наборов tools:', len(tls), ' топ:', tls.most_common(4))

# 2) первый input
def first_user(b):
    for it in b.get('input') or []:
        c = it.get('content')
        if isinstance(c, list): c = ' '.join(x.get('text', '') for x in c if isinstance(x, dict))
        if it.get('role') in ('user', 'developer', 'system'): return it.get('role'), (c or '')
    return None, ''
heads = collections.Counter(hashlib.sha1(first_user(b)[1][:4000].encode()).hexdigest()[:8] for _, b in first.values())
print('разных начал input (первые 4000 знаков):', len(heads), ' топ:', heads.most_common(4))

# 3) общий префикс всего сериализованного запроса (в порядке отправки) для пар сессий
def serial(b):
    d = dict(b); d.pop('prompt_cache_key', None)
    return json.dumps({k: d[k] for k in ('instructions', 'tools', 'input') if k in d}, ensure_ascii=False)
ss = {sid: serial(b) for sid, (ts, b) in first.items()}
keys = list(ss)
import itertools, random
random.seed(1)
pairs = random.sample(list(itertools.combinations(keys, 2)), min(200, len(keys) * (len(keys) - 1) // 2))
def common(a, b):
    n = min(len(a), len(b)); i = 0
    while i < n and a[i] == b[i]: i += 1
    return i
cs = sorted(common(ss[a], ss[b]) / max(1, min(len(ss[a]), len(ss[b]))) for a, b in pairs)
print('\nдоля общего начала между парой сессий (по длине короткого): p10 %.2f, медиана %.2f, p90 %.2f' % (cs[len(cs)//10], cs[len(cs)//2], cs[len(cs)*9//10]))

# 4) где первое расхождение и что там: берём самую частую пару и печатаем контекст
ex = []
for a, b in pairs[:60]:
    i = common(ss[a], ss[b])
    if i < min(len(ss[a]), len(ss[b])): ex.append((i, a, b))
ex.sort()
seen = collections.Counter()
print('\nпримеры первого расхождения (позиция, 60 знаков до и два варианта после):')
for i, a, b in ex[:200]:
    key = (ss[a][max(0, i - 25):i], ss[a][i:i + 40], ss[b][i:i + 40])
    seen[key] += 1
for (pre, x, y), n in seen.most_common(8):
    print(f'  ×{n}: …{pre!r} | A:{x!r} | B:{y!r}')

# ── 5) Что в instructions общее ПОСЛЕ роли, и где в запросе стоят tools ──────────────────────────────────────────
print('\n── instructions: общее ядро между профессиями')
uniq = {}
for _, b in first.values():
    uniq.setdefault(hashlib.sha1((b.get('instructions') or '').encode()).hexdigest()[:8], b.get('instructions') or '')
texts = list(uniq.values())
print('разных instructions:', len(texts), ' длины:', sorted(len(t) for t in texts))
def lcs_prefix(a, b):
    i = 0
    while i < min(len(a), len(b)) and a[i] == b[i]: i += 1
    return i
def lcs_suffix(a, b):
    i = 0
    while i < min(len(a), len(b)) and a[-1 - i] == b[-1 - i]: i += 1
    return i
pp = [lcs_prefix(a, b) for a, b in itertools.combinations(texts, 2)]
ss_ = [lcs_suffix(a, b) for a, b in itertools.combinations(texts, 2)]
print('общее НАЧАЛО между профессиями, знаков: min %d, медиана %d, max %d' % (min(pp), sorted(pp)[len(pp)//2], max(pp)))
print('общий КОНЕЦ между профессиями, знаков: min %d, медиана %d, max %d' % (min(ss_), sorted(ss_)[len(ss_)//2], max(ss_)))
# сколько каждой instructions приходится на абзацы, встречающиеся у ВСЕХ профессий
paras = [set(p.strip() for p in t.split('\n\n') if p.strip()) for t in texts]
common = set.intersection(*paras) if paras else set()
tot = [sum(len(p) for p in t.split('\n\n')) for t in texts]
cm = sum(len(p) for p in common)
print('абзацев, общих у ВСЕХ профессий: %d, это %d знаков (%.0f%% средней instructions)' % (len(common), cm, 100 * cm / (sum(tot) / len(tot))))

# где в тексте стоят общие абзацы (по относительной позиции) — если в КОНЦЕ, то они не попадают в кэшируемое начало
t0 = texts[0]
pos = [t0.find(p) / max(1, len(t0)) for p in common if t0.find(p) >= 0]
if pos: print('общие абзацы в первой instructions стоят на относительных позициях: min %.2f, медиана %.2f, max %.2f' % (min(pos), sorted(pos)[len(pos)//2], max(pos)))

# что меняется ВНУТРИ одной профессии между сессиями (даты, номера, пути)
print('\n── одна и та же профессия, разные сессии: что различается в instructions')
import re
byins = collections.defaultdict(list)
for sid, (_, b) in first.items(): byins[hashlib.sha1((b.get('instructions') or '').encode()).hexdigest()[:8]].append((sid, b))
# профессии, у которых совпала только роль: сравним инструкции с одинаковым началом в 200 знаков
groups = collections.defaultdict(list)
for h, t in uniq.items(): groups[t[:200]].append((h, t))
shown = 0
for k, g in groups.items():
    if len(g) > 1 and shown < 3:
        a, c = g[0][1], g[1][1]
        sm = difflib.SequenceMatcher(None, a, c, autojunk=False)
        diffs = [(a[i1:i2][:80], c[j1:j2][:80]) for tag, i1, i2, j1, j2 in sm.get_opcodes() if tag != 'equal'][:6]
        print('  начало', repr(k[:70]), '— вариантов', len(g)); [print('    ', d) for d in diffs]; shown += 1
if shown == 0: print('  (в этой выборке у каждой профессии instructions один: внутри профессии не меняется)')
