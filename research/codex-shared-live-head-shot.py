#!/usr/bin/env python3
"""
ОДИН выстрел по слову фаундера 14.12.2026 (TG 108068): голова ТА ЖЕ, что у живой сессии общей группы (instructions + tools + первое
сообщение, побайтно; проверено офлайн: перевод через дверь даёт те же instructions/tools/input[0]) — чтобы читать уже записанный кэш,
а не писать холодный. Новый номер сессии в общей группе (хэш < доли в юните). Печатает usage.
Запуск: python3 -I research/codex-shared-live-head-shot.py <файл-тела-живой-сессии> [доля=10] [control]
"""
import hashlib, json, sys, urllib.request, uuid

URL = 'http://127.0.0.1:5050/codex/v1/messages'


def bucket(sid):
    h = hashlib.sha256(sid.encode()).digest()
    return ((h[0] << 8) | h[1]) % 100


def main():
    d = json.load(open(sys.argv[1]))
    percent = int(sys.argv[2]) if len(sys.argv) > 2 else 10
    control = len(sys.argv) > 3 and sys.argv[3] == 'control'   # контрольная группа: номер с хэшем >= доли, заголовок поставщику = сам номер
    nonce = uuid.uuid4().hex[:8]
    i = 0
    while (bucket(f'probe-live-{nonce}-{i}') < percent) if control else (bucket(f'probe-live-{nonce}-{i}') >= percent):
        i += 1
    sid = f'probe-live-{nonce}-{i}'
    body = {
        'model': d['model'], 'max_tokens': 16, 'stream': False,
        'system': [{'type': 'text', 'text': d['instructions']}],
        'tools': [{'name': t['name'], 'description': t['description'], 'input_schema': t['parameters']} for t in d['tools']],
        'messages': [{'role': 'user', 'content': [{'type': 'text', 'text': d['input'][0]['content'][0]['text']}]}],
        'output_config': {'effort': (d.get('reasoning') or {}).get('effort', 'medium')},
    }
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), method='POST', headers={
        'content-type': 'application/json', 'x-opencode-session-id': sid, 'anthropic-version': '2023-06-01'})
    u = json.load(urllib.request.urlopen(req, timeout=180)).get('usage', {})
    total = u.get('input_tokens', 0) + u.get('cache_read_input_tokens', 0)
    print('сессия', sid, 'корзина', bucket(sid), '| всего входа', total, '| из кэша', u.get('cache_read_input_tokens', 0))


if __name__ == '__main__':
    main()
