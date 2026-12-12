import json,glob,os,hashlib,collections,re,itertools
D=os.path.expanduser('~/.claude-local/proxy-body-dumps')
fs=sorted(glob.glob(D+'/*.json'),key=os.path.getmtime)[-1500:]
seen={}; allreq=[]
for f in fs:
    if f.endswith('.meta.json'): continue
    try: b=json.load(open(f)); m=json.load(open(f[:-5]+'.meta.json'))
    except Exception: continue
    if not str(b.get('model','')).startswith('gpt-'): continue
    allreq.append((m['sessionId'],b)); seen.setdefault(m['sessionId'],b)
# A) instructions: один абзац за другим, нумерация; какие абзацы у всех, какие нет
texts={}
for sid,b in seen.items(): texts.setdefault(hashlib.sha1(b['instructions'].encode()).hexdigest()[:8],b['instructions'])
paras={h:[p for p in t.split('\n\n') if p.strip()] for h,t in texts.items()}
common=set.intersection(*[set(p) for p in paras.values()])
h0=list(paras)[0]
print('instructions профессии',h0,'— абзацы по порядку (O=общий у всех, R=роль/специфичный):')
for i,p in enumerate(paras[h0][:40]): print(f'  {i:2d} {"O" if p in common else "R"} {len(p):5d} {p[:70]!r}')
# B) внутри одной instructions между запросами РАЗНЫХ сессий — меняются ли instructions/tools вообще между запросами одной сессии
bys=collections.defaultdict(set)
for sid,b in allreq: bys[sid].add(hashlib.sha1(b['instructions'].encode()).hexdigest()[:8])
print('\nсессий, у которых instructions менялись ВНУТРИ сессии:',sum(1 for v in bys.values() if len(v)>1),'из',len(bys))
byt=collections.defaultdict(set)
for sid,b in allreq: byt[sid].add(hashlib.sha1(json.dumps(b['tools']).encode()).hexdigest()[:8])
print('сессий, у которых tools менялись внутри сессии:',sum(1 for v in byt.values() if len(v)>1),'из',len(byt))
# C) даты/номера/пути в instructions и в начале input
pat={'дата ISO':r'\b20\d\d-\d\d-\d\d\b','время':r'\b\d\d:\d\d(:\d\d)?\b','uuid':r'\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b','ses_':r'ses_[A-Za-z0-9]{8,}','путь /home':r'/home/[a-z]+/[^\s"\\]+','cwd':r'[Cc]urrent (working )?directory'}
for name,rx in pat.items():
    hit=sum(1 for t in texts.values() if re.search(rx,t))
    print(f'  в instructions «{name}»: {hit} из {len(texts)} вариантов')
# D) первый input: что в начале — окружение, дата, имя агента?
heads=collections.Counter()
ex=None
for sid,b in seen.items():
    for it in b['input']:
        c=it.get('content'); 
        if isinstance(c,list): c=' '.join(x.get('text','') for x in c if isinstance(x,dict))
        if it.get('role') in ('user','developer','system') and c:
            heads[hashlib.sha1(c[:1500].encode()).hexdigest()[:8]]+=1
            if ex is None: ex=c[:700]
            break
print('\nпервое сообщение input: разных начал (1500 знаков)',len(heads),'из',len(seen),'сессий; пример:'); print(repr(ex))
