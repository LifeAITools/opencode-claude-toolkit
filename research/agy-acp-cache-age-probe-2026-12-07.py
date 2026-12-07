#!/usr/bin/env python3
"""ОДНО возобновление сессии agy по номеру и ОДИН короткий ход: сколько из префикса прочиталось из кэша при данном возрасте сессии.
Использование: python3 agy-acp-cache-age-probe.py <sessionId> <возраст_мин_для_подписи>. Ничего не пишет, ход — одно слово."""
import subprocess, json, sys, time, threading, queue
sid, age = sys.argv[1], sys.argv[2]
p = subprocess.Popen(['agy','acp'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, cwd='/tmp', bufsize=1)
q = queue.Queue(); threading.Thread(target=lambda: [q.put(l) for l in p.stdout] or q.put(None), daemon=True).start()
rid=[0]
def call(method, params, timeout=90):
    rid[0]+=1; me=rid[0]; p.stdin.write(json.dumps({'jsonrpc':'2.0','id':me,'method':method,'params':params})+'\n'); p.stdin.flush(); t0=time.time()
    while time.time()-t0<timeout:
        try: l=q.get(timeout=1)
        except queue.Empty: continue
        if l is None: return None
        try: m=json.loads(l)
        except Exception: continue
        if 'method' in m and 'id' in m:
            p.stdin.write(json.dumps({'jsonrpc':'2.0','id':m['id'],'error':{'code':-32601,'message':'no'}})+'\n'); p.stdin.flush(); continue
        if m.get('id')==me: return m
    return 'timeout'
call('initialize',{'protocolVersion':1,'clientCapabilities':{}})
r = call('session/resume',{'sessionId':sid,'cwd':'/tmp','mcpServers':[]},40)
print('возраст сессии', age, 'мин | resume:', 'ok' if isinstance(r,dict) and 'result' in r else r)
m = call('session/prompt',{'sessionId':sid,'prompt':[{'type':'text','text':'Reply with the single word OK'}]})
u = (m or {}).get('result',{}).get('usage') if isinstance(m,dict) else None
if u: print('вход', u['inputTokens'], '| из кэша', u['cachedReadTokens'], '| записано в кэш', u['cachedWriteTokens'], '| доля чтения от (вход+кэш): %.0f%%' % (100*u['cachedReadTokens']/max(1,u['inputTokens']+u['cachedReadTokens'])))
else: print('ответ:', str(m)[:200])
p.stdin.close(); time.sleep(1); p.terminate()
