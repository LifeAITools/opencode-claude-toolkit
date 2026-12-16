#!/usr/bin/env python3
"""Проба пути Гуру (задача 2519d9b2, слово фаундера TG 108927 «да, сделай запрос и проверь»).

Что проверяет на штатном клиенте `agy acp` (без Harness):
  1. выбор модели gemini-pro-orchestrator-neon внутри протокола (session/set_model);
  2. режим plan (session/set_mode) — Гуру только читает;
  3. два вопроса в ОДНОМ живом процессе идут в один разговор (помнит слово) и второй читает кэш;
  4. НОВЫЙ процесс по сохранённому номеру (session/resume|load) продолжает тот же разговор и читает кэш.
Цена: три коротких вопроса из подписки Gemini (Antigravity), ничего не пишет.
Запуск: python3 -I agy-acp-guru-continuity-probe-2026-12-16.py [model]
"""
import json, os, queue, subprocess, sys, tempfile, threading, time

MODEL = sys.argv[1] if len(sys.argv) > 1 else 'gemini-pro-orchestrator-neon'
CWD = tempfile.mkdtemp(prefix='agy-guru-probe-')


def mk():
    p = subprocess.Popen(['agy', 'acp'], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, text=True, cwd=CWD, bufsize=1)
    q = queue.Queue()
    threading.Thread(target=lambda: [q.put(l) for l in p.stdout] or q.put(None), daemon=True).start()
    return p, q, [0]


def call(P, method, params, timeout=180):
    p, q, rid = P
    rid[0] += 1
    me = rid[0]
    p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': me, 'method': method, 'params': params}) + '\n')
    p.stdin.flush()
    t0, upd = time.time(), []
    while time.time() - t0 < timeout:
        try:
            l = q.get(timeout=1)
        except queue.Empty:
            continue
        if l is None:
            return None, upd
        try:
            m = json.loads(l)
        except Exception:
            continue
        if m.get('method') == 'session/update':
            upd.append(m['params'].get('update', {}))
            continue
        if 'method' in m and 'id' in m:  # разрешения и прочие встречные запросы — отказ
            if m['method'] == 'session/request_permission':
                print('  !! запрос разрешения:', (m['params'].get('toolCall') or {}).get('title'))
                p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'outcome': {'outcome': 'cancelled'}}}) + '\n')
            else:
                p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'error': {'code': -32601, 'message': 'no'}}) + '\n')
            p.stdin.flush()
            continue
        if m.get('id') == me:
            return m, upd
    return None, upd


def text(upd):
    return ''.join((u.get('content') or {}).get('text', '') for u in upd if u.get('sessionUpdate') == 'agent_message_chunk')


def show(tag, m, upd):
    res = (m or {}).get('result') or {}
    err = (m or {}).get('error')
    kinds = {}
    for u in upd:
        kinds[u.get('sessionUpdate')] = kinds.get(u.get('sessionUpdate'), 0) + 1
    print(f'{tag}: ответ={text(upd)!r} stop={res.get("stopReason")} usage={json.dumps(res.get("usage"))} '
          f'err={json.dumps(err)[:200] if err else None} обновления={kinds}')


def setup(P, sid):
    for meth, params in (('session/set_model', {'sessionId': sid, 'modelId': MODEL}),
                         ('session/set_mode', {'sessionId': sid, 'modeId': 'plan'})):
        m, _ = call(P, meth, params, 30)
        print(f'{meth}:', 'ok' if m and 'result' in m else json.dumps((m or {}).get('error'))[:200])


print('cwd:', CWD, '| модель:', MODEL)
A = mk()
m, _ = call(A, 'initialize', {'protocolVersion': 1, 'clientCapabilities': {}}, 30)
caps = ((m or {}).get('result') or {}).get('agentCapabilities') or {}
print('agentCapabilities:', json.dumps(caps, ensure_ascii=False)[:600])
m, _ = call(A, 'session/new', {'cwd': CWD, 'mcpServers': []}, 60)
r = (m or {}).get('result') or {}
sid = r['sessionId']
ids = [x.get('modelId') for x in ((r.get('models') or {}).get('availableModels') or [])]
print('session/new: sid', sid, '| модель по умолчанию:', (r.get('models') or {}).get('currentModelId'),
      '| наша в списке:', MODEL in ids, '| режимы:', [x.get('id') for x in ((r.get('modes') or {}).get('availableModes') or [])])
setup(A, sid)
show('процесс A, вопрос 1', *call(A, 'session/prompt', {'sessionId': sid, 'prompt': [{'type': 'text', 'text': 'Remember the code word HERON. Reply with exactly: OK'}]}))
show('процесс A, вопрос 2', *call(A, 'session/prompt', {'sessionId': sid, 'prompt': [{'type': 'text', 'text': 'What code word did I give you? Reply with the word only.'}]}))
A[0].stdin.close(); time.sleep(2); A[0].terminate()

B = mk()
call(B, 'initialize', {'protocolVersion': 1, 'clientCapabilities': {}}, 30)
for meth in ('session/resume', 'session/load'):
    m, u = call(B, meth, {'sessionId': sid, 'cwd': CWD, 'mcpServers': []}, 60)
    print(f'{meth}:', 'ok' if m and 'result' in m else json.dumps((m or {}).get('error'))[:200])
    if m and 'result' in m:
        cur = ((m['result'].get('models') or {}).get('currentModelId'))
        print('  модель после возврата:', cur)
        break
setup(B, sid)
show('процесс B (новый), вопрос 3', *call(B, 'session/prompt', {'sessionId': sid, 'prompt': [{'type': 'text', 'text': 'Repeat the code word from the start of our conversation. Word only.'}]}))
B[0].stdin.close(); time.sleep(1); B[0].terminate()
print('файлы в cwd после пробы:', os.listdir(CWD))
