#!/usr/bin/env python3
"""Проба `agy acp` по форме вызовов драйвера Harness (subagent-acp/src/run.ts):
initialize{protocolVersion,clientCapabilities:{}} -> session/new{cwd,mcpServers:[]} -> session/prompt.
Печатает: что принял, что вернул, собран ли итоговый текст из agent_message_chunk, какие запросы разрешений приходили.
Стоимость: один prompt на самой дешёвой модели (десятки токенов)."""
import subprocess, json, sys, time, threading, queue
MODEL = sys.argv[1] if len(sys.argv) > 1 else 'gemini-4-hydrogen-low'
PERM = sys.argv[2] if len(sys.argv) > 2 else 'reject'
cmd = ['agy', 'acp']
p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, cwd='/tmp', bufsize=1)
q = queue.Queue()
threading.Thread(target=lambda: [q.put(l) for l in p.stdout] or q.put(None), daemon=True).start()
rid = 0
def send(method, params):
    global rid; rid += 1
    p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': rid, 'method': method, 'params': params}) + '\n'); p.stdin.flush(); return rid
def wait(want, timeout=60, collect=None):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try: l = q.get(timeout=1)
        except queue.Empty: continue
        if l is None: return ('EOF', None)
        try: m = json.loads(l)
        except Exception: print('  не JSON:', l[:120]); continue
        if m.get('method') == 'session/update' and collect is not None:
            u = m['params'].get('update', {}); collect.append(u)
        elif m.get('method') == 'session/request_permission':
            opts = m['params'].get('options', [])
            pick = next((o for o in opts if o.get('kind', '').startswith('allow')), opts[0]) if PERM == 'allow' else next((o for o in opts if o.get('kind', '').startswith('reject')), None)
            print('  запрос разрешения:', m['params'].get('toolCall', {}).get('title') or m['params'].get('toolCall'), '| варианты:', [o.get('kind') for o in opts], '-> отвечаю', pick and pick.get('kind'))
            resp = {'outcome': {'outcome': 'selected', 'optionId': pick['optionId']}} if pick else {'outcome': {'outcome': 'cancelled'}}
            p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': resp}) + '\n'); p.stdin.flush()
        elif m.get('id') == want: return ('ok', m)
        elif 'method' in m and 'id' in m:
            print('  входящий запрос от агента:', m['method'])
            p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'error': {'code': -32601, 'message': 'not supported'}}) + '\n'); p.stdin.flush()
    return ('timeout', None)
res = {}
for ver in (1, 0):
    r = send('initialize', {'protocolVersion': ver, 'clientCapabilities': {}})
    st, m = wait(r, 20)
    print(f'initialize protocolVersion={ver}:', st); print('  agentCapabilities:', json.dumps((m.get('result') or {}).get('agentCapabilities'), ensure_ascii=False)[:900] if m else '')
    if st == 'ok' and 'result' in m: res['init'] = m['result']; break
if 'init' not in res: print('ИТОГ: initialize не принят'); p.kill(); sys.exit(1)
r = send('session/new', {'cwd': '/tmp', 'mcpServers': []}); st, m = wait(r, 30)
rr=(m or {}).get('result') or {}; print('session/new:', st, '| ключи ответа:', list(rr.keys()), '| моделей:', len((rr.get('models') or {}).get('availableModels') or []), '| текущая:', (rr.get('models') or {}).get('currentModelId'), '| режимы:', [x.get('id') for x in ((rr.get('modes') or {}).get('availableModes') or [])])
if st != 'ok' or 'result' not in m: print('ИТОГ: session/new не принят'); p.kill(); sys.exit(1)
sid = m['result']['sessionId']
upd = []
r = send('session/prompt', {'sessionId': sid, 'prompt': [{'type': 'text', 'text': 'Reply with the single word PONG'}]})
st, m = wait(r, 90, upd)
print('session/prompt:', st, json.dumps((m or {}).get('result') or (m or {}).get('error'))[:200])
kinds = {}
for u in upd: kinds[u.get('sessionUpdate')] = kinds.get(u.get('sessionUpdate'), 0) + 1
print('виды обновлений:', kinds)
text = ''.join((u.get('content') or {}).get('text', '') for u in upd if u.get('sessionUpdate') == 'agent_message_chunk')
print('ИТОГОВЫЙ ТЕКСТ из agent_message_chunk:', repr(text))
p.stdin.close(); time.sleep(1); p.terminate()
