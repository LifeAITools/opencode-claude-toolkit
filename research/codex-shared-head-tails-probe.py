#!/usr/bin/env python3
"""
Опыт по слову фаундера 14.12.2026 (TG 108056): минимальная общая голова + очень маленький РАЗНЫЙ хвост, несколько сессий под ОДНИМ
общим именем заголовка (shared:<модель>). Вопрос: читают ли все сначала общее начало, и не мешают ли разные хвосты друг другу.

Порядок: S1+хвост1, S2+хвост2, S3+хвост3, потом S1 и S2 повторно (их хвосты уже записаны). Всего 5 запросов; свежий вход ~ одна голова
(~2,4 тыс. токенов, меньше записать кэш нельзя: голова ~1,1 тыс. кэш не записала) + пять хвостов по ~20 токенов.
Идёт ЧЕРЕЗ дверь прокси; номера сессий подобраны так, чтобы все три попали в общую группу (хэш номера < доли в юните).
Запуск: python3 -I research/codex-shared-head-tails-probe.py [доля_в_юните=10]
"""
import hashlib, json, sys, time, urllib.request, uuid, glob, os

DUMPS = '/home/relishev/.claude-local/proxy-body-dumps'
URL = 'http://127.0.0.1:5050/codex/v1/messages'
MODEL = 'gpt-6.2-sol'
PERCENT = int(sys.argv[1]) if len(sys.argv) > 1 else 10
HEAD_CHARS = 10500   # ≈ 2,3 тыс. токенов
PAUSE_S = 6
WRITE_WAIT_S = int(os.environ.get('WRITE_WAIT_S', '0'))  # пауза после ПЕРВОЙ записи: дать кэшу поставщика успеть


def bucket(sid):
    h = hashlib.sha256(sid.encode()).digest()
    return ((h[0] << 8) | h[1]) % 100


def real_head():
    for f in sorted(glob.glob(DUMPS + '/proxy-*.json'), key=os.path.getmtime, reverse=True):
        if f.endswith('.meta.json'):
            continue
        try:
            b = json.load(open(f))
        except Exception:
            continue
        ins = b.get('instructions') if isinstance(b, dict) else None
        if ins and len(ins) >= HEAD_CHARS:
            return ins[:HEAD_CHARS]
    raise SystemExit('нет настоящей головы в дампах')


def pick_sessions(n, nonce):
    out, i = [], 0
    while len(out) < n:
        sid = f'probe-tails-{nonce}-{i}'
        if bucket(sid) < PERCENT:
            out.append(sid)
        i += 1
    return out


def call(sid, head, tail, label):
    body = {
        'model': MODEL, 'max_tokens': 16, 'stream': False,
        'system': [{'type': 'text', 'text': head}],
        'messages': [{'role': 'user', 'content': tail}],
        'output_config': {'effort': 'low'},
    }
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), method='POST', headers={
        'content-type': 'application/json', 'x-opencode-session-id': sid, 'anthropic-version': '2023-06-01'})
    u = json.load(urllib.request.urlopen(req, timeout=120)).get('usage', {})
    total = u.get('input_tokens', 0) + u.get('cache_read_input_tokens', 0)
    print(f"{label:10s} всего {total:5d} из кэша {u.get('cache_read_input_tokens', 0):5d}", flush=True)
    return u


def main():
    nonce = uuid.uuid4().hex[:8]
    head = f'[probe {nonce}]\n' + real_head()
    s = pick_sessions(3, nonce)
    tails = ['Reply with the word ALPHA.', 'Reply with the word BRAVO and nothing else.', 'Answer: CHARLIE.']
    print('сессии', [x[-12:] for x in s], 'корзины', [bucket(x) for x in s])
    plan = [(0, 'S1 хвост1'), (1, 'S2 хвост2'), (2, 'S3 хвост3'), (0, 'S1 повтор'), (1, 'S2 повтор')]
    for n, (idx, label) in enumerate(plan):
        call(s[idx], head, tails[idx], label)
        time.sleep(WRITE_WAIT_S if (n == 0 and WRITE_WAIT_S) else PAUSE_S)


if __name__ == '__main__':
    main()
