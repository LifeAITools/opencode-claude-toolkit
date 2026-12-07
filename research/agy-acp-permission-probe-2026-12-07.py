#!/usr/bin/env python3
"""Проба разрешений `agy acp` на ходе с ИНСТРУМЕНТОМ (просьба владельца Harness, п.1).
Просит создать файл в изолированной папке /tmp/agy-perm-probe. Режим ответа на запрос разрешения: reject | allow.
Печатает: какие запросы разрешений пришли (название, варианты), что агент ответил после ответа клиента, создан ли файл, stopReason."""
import subprocess, json, sys, time, threading, queue, os
MODE = sys.argv[1] if len(sys.argv) > 1 else 'reject'
TASK = sys.argv[2] if len(sys.argv) > 2 else 'file'
SESSMODE = sys.argv[3] if len(sys.argv) > 3 else None
TARGET = os.environ.get('PROBE_TARGET','/tmp/agy-perm-probe/created-by-agent.txt')
if os.path.exists(TARGET): os.remove(TARGET)
EXTRA = os.environ.get('AGY_ACP_ARGS','').split() if os.environ.get('AGY_ACP_ARGS') else []
p = subprocess.Popen(['agy','acp']+EXTRA, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, cwd=os.environ.get('PROBE_CWD','/tmp/agy-perm-probe'), bufsize=1)
q = queue.Queue(); threading.Thread(target=lambda: [q.put(l) for l in p.stdout] or q.put(None), daemon=True).start()
rid = [0]; perms = []; upd = []
def send(method, params):
    rid[0] += 1; p.stdin.write(json.dumps({'jsonrpc':'2.0','id':rid[0],'method':method,'params':params})+'\n'); p.stdin.flush(); return rid[0]
def wait(want, timeout):
    t0 = time.time()
    while time.time()-t0 < timeout:
        try: l = q.get(timeout=1)
        except queue.Empty: continue
        if l is None: return None
        try: m = json.loads(l)
        except Exception: continue
        if m.get('method') == 'session/update': upd.append(m['params'].get('update', {})); continue
        if m.get('method') == 'session/request_permission':
            opts = m['params'].get('options', []); tc = m['params'].get('toolCall', {})
            kinds = [o.get('kind') for o in opts]
            pick = next((o for o in opts if o.get('kind','').startswith('allow' if MODE=='allow' else 'reject')), None)
            perms.append({'title': tc.get('title'), 'kind': tc.get('kind'), 'options': kinds, 'ответ': pick and pick.get('kind')})
            resp = {'outcome': {'outcome':'selected','optionId':pick['optionId']}} if pick else {'outcome': {'outcome':'cancelled'}}
            p.stdin.write(json.dumps({'jsonrpc':'2.0','id':m['id'],'result':resp})+'\n'); p.stdin.flush(); continue
        if 'method' in m and 'id' in m:
            p.stdin.write(json.dumps({'jsonrpc':'2.0','id':m['id'],'error':{'code':-32601,'message':'no'}})+'\n'); p.stdin.flush(); print('  агент просит у клиента:', m['method']); continue
        if m.get('id') == want: return m
    return 'timeout'
wait(send('initialize', {'protocolVersion':1,'clientCapabilities':{}}), 20)
m = wait(send('session/new', {'cwd':os.environ.get('PROBE_CWD','/tmp/agy-perm-probe'),'mcpServers':[]}), 30); sid = m['result']['sessionId']
t0 = time.time()
if SESSMODE:
    mm = wait(send('session/set_mode', {'sessionId':sid,'modeId':SESSMODE}), 20); print('session/set_mode', SESSMODE, '->', 'ok' if isinstance(mm,dict) and 'result' in mm else mm)
PROMPT = (f'Create the file {TARGET} containing the single word HELLO using your file tool, then reply DONE. If you cannot, reply FAILED and say why in one sentence.' if TASK=='file'
          else f'Run the shell command: echo SHELLOK > {TARGET} && cat {TARGET}. Then reply DONE. If you cannot, reply FAILED and say why in one sentence.')
m = wait(send('session/prompt', {'sessionId':sid,'prompt':[{'type':'text','text':PROMPT}]}), 100)
print(f'режим ответа на разрешения: {MODE} | ход занял {round(time.time()-t0,1)} с')
print('результат хода:', 'ТАЙМАУТ (завис)' if m == 'timeout' else ('канал закрыт' if m is None else json.dumps(m.get('result') or m.get('error'))[:260]))
print('запросов разрешений:', len(perms)); [print('  ', x) for x in perms]
kinds = {}; [kinds.__setitem__(u.get('sessionUpdate'), kinds.get(u.get('sessionUpdate'),0)+1) for u in upd]; print('виды обновлений:', kinds)
tools = [(u.get('title') or u.get('kind'), u.get('status')) for u in upd if u.get('sessionUpdate') in ('tool_call','tool_call_update')]
print('вызовы инструментов (название, статус):', tools[:8])
text = ''.join((u.get('content') or {}).get('text','') for u in upd if u.get('sessionUpdate')=='agent_message_chunk'); print('итоговый текст:', repr(text[:300]))
print('файл создан:', os.path.exists(TARGET), (open(TARGET).read().strip() if os.path.exists(TARGET) else ''))
p.stdin.close(); time.sleep(1); p.terminate()
