#!/usr/bin/env python3
"""Проба возобновления сессии в `agy acp`: процесс 1 создаёт сессию и делает ход; процесс 2 (новый) делает session/resume (или load)
по номеру и делает второй ход. Смотрим вход и cachedReadTokens на втором ходе. Два хода по одному слову на модели по умолчанию."""
import subprocess, json, sys, time, threading, queue
def mk():
    p = subprocess.Popen(['agy','acp'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, cwd='/tmp', bufsize=1)
    q = queue.Queue(); threading.Thread(target=lambda: [q.put(l) for l in p.stdout] or q.put(None), daemon=True).start()
    return p, q, [0]
def call(P, method, params, timeout=90):
    p,q,rid = P; rid[0]+=1; me=rid[0]
    p.stdin.write(json.dumps({'jsonrpc':'2.0','id':me,'method':method,'params':params})+'\n'); p.stdin.flush()
    t0=time.time(); upd=[]
    while time.time()-t0<timeout:
        try: l=q.get(timeout=1)
        except queue.Empty: continue
        if l is None: return None, upd
        try: m=json.loads(l)
        except Exception: continue
        if m.get('method')=='session/update': upd.append(m['params'].get('update',{})); continue
        if 'method' in m and 'id' in m:
            p.stdin.write(json.dumps({'jsonrpc':'2.0','id':m['id'],'error':{'code':-32601,'message':'no'}})+'\n'); p.stdin.flush(); continue
        if m.get('id')==me: return m, upd
    return None, upd
def text(upd): return ''.join((u.get('content') or {}).get('text','') for u in upd if u.get('sessionUpdate')=='agent_message_chunk')
A = mk()
call(A,'initialize',{'protocolVersion':1,'clientCapabilities':{}})
m,_ = call(A,'session/new',{'cwd':'/tmp','mcpServers':[]}); sid=m['result']['sessionId']
m,u = call(A,'session/prompt',{'sessionId':sid,'prompt':[{'type':'text','text':'Remember the word KITE. Reply only: OK'}]})
print('процесс 1, ход 1:', repr(text(u)), m['result']['usage'])
A[0].stdin.close(); time.sleep(2); A[0].terminate()
B = mk()
call(B,'initialize',{'protocolVersion':1,'clientCapabilities':{}})
for meth in ('session/resume','session/load'):
    m,u = call(B, meth, {'sessionId':sid,'cwd':'/tmp','mcpServers':[]}, 40)
    print(meth+':', 'ошибка' if (m and 'error' in m) else ('ok' if m else 'нет ответа'), (json.dumps((m or {}).get('error'))[:160] if m and 'error' in m else ''))
    if m and 'result' in m: break
m,u = call(B,'session/prompt',{'sessionId':sid,'prompt':[{'type':'text','text':'What word did I ask you to remember? Reply only with the word.'}]})
print('процесс 2, ход 2:', repr(text(u)), (m or {}).get('result',{}).get('usage'))
B[0].stdin.close(); time.sleep(1); B[0].terminate()
