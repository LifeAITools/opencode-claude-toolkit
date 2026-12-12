import json,glob,os,hashlib,collections,itertools
D=os.path.expanduser('~/.claude-local/proxy-body-dumps')
seen={}
for f in sorted(glob.glob(D+'/*.json'),key=os.path.getmtime)[-1500:]:
    if f.endswith('.meta.json'): continue
    try: b=json.load(open(f)); m=json.load(open(f[:-5]+'.meta.json'))
    except Exception: continue
    if str(b.get('model','')).startswith('gpt-'): seen.setdefault(m['sessionId'],b)
ins={}; 
for sid,b in seen.items(): ins.setdefault(hashlib.sha1(b['instructions'].encode()).hexdigest()[:8],b)
tools_len=len(json.dumps(list(ins.values())[0]['tools'],ensure_ascii=False))
paras={h:[p for p in b['instructions'].split('\n\n') if p.strip()] for h,b in ins.items()}
common=set.intersection(*[set(p) for p in paras.values()])
# сколько знаков из instructions сегодня попадает в общее начало между профессиями vs сколько могло бы, если все R-абзацы стояли после O
cur=[];opt=[]
hs=list(paras)
for a,b in itertools.combinations(hs,2):
    ta='\n\n'.join(paras[a]); tb='\n\n'.join(paras[b]); i=0
    while i<min(len(ta),len(tb)) and ta[i]==tb[i]: i+=1
    cur.append(i)
    oa=[p for p in paras[a] if p in common]; 
    opt.append(sum(len(p)+2 for p in oa))   # если бы общие абзацы шли ПЕРВЫМИ и в одном порядке
print('instructions профессий:',len(ins),' средняя длина знаков: %d' % (sum(len(b['instructions']) for b in ins.values())/len(ins)))
print('tools: %d знаков, наборов %d' % (tools_len,len({hashlib.sha1(json.dumps(b['tools']).encode()).hexdigest()[:8] for b in ins.values()})))
print('общее начало между профессиями сегодня: медиана %d знаков; если общие абзацы стояли первыми: ~%d знаков' % (sorted(cur)[len(cur)//2], sorted(opt)[len(opt)//2]))
# порядок tools и instructions в теле: что идёт первым в сериализации ответа поставщику
b0=list(ins.values())[0]; print('порядок ключей тела:',list(b0.keys()))
# сколько знаков tools общих ЦЕЛИКОМ (если tools стоят в запросе отдельно от instructions и первыми, кэшируются отдельно?)
tl=collections.Counter(hashlib.sha1(json.dumps(b['tools']).encode()).hexdigest()[:8] for b in seen.values()); print('tools: вариантов',len(tl),dict(tl))
import statistics
n=sum(len(b['input']) for b in seen.values())/len(seen); print('средних элементов input у первого запроса сессии: %.1f' % n)
