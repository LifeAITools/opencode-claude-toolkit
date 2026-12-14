#!/usr/bin/env python3
"""
Опыт по слову фаундера 14.12.2026 (TG 108040): при ОДНОМ session_id отдаём голову A, потом голову B,
потом снова A, потом снова B — читает ли поставщик кэш обеих, или B затирает A.

Головы A и B — настоящие instructions из сохранённых тел (кодировщик и руководитель проекта dsh):
общее начало ~58 знаков, дальше разные. Каждая ~3 тыс. токенов, выше порога записи кэша (1024).
Всего 4 запроса, свежего входа около 12 тыс. токенов. Идёт ЧЕРЕЗ дверь прокси, а не мимо неё.

Запуск: python3 -I research/codex-session-id-two-heads-probe.py  (после слова фаундера; печатает usage каждого ответа)
"""
import json, time, uuid, urllib.request, glob, os, hashlib

DUMPS = '/home/relishev/.claude-local/proxy-body-dumps'
URL = 'http://127.0.0.1:5050/codex/v1/messages'
MODEL = 'gpt-6.2-sol'
PAUSE_S = 8


def heads():
    out = {}
    for f in sorted(glob.glob(DUMPS + '/proxy-*.json'), key=os.path.getmtime, reverse=True):
        if f.endswith('.meta.json'):
            continue
        try:
            b = json.load(open(f))
        except Exception:
            continue
        ins = b.get('instructions') if isinstance(b, dict) else None
        if not ins or len(ins) < 9000:
            continue
        key = ins[:120]
        if 'coding agent' in ins[:160]:
            out.setdefault('A', ins)
        elif 'project lead' in ins[:160]:
            out.setdefault('B', ins)
        if len(out) == 2:
            break
    return out


def call(session, system, label):
    body = {
        'model': MODEL,
        'max_tokens': 16,
        'stream': False,
        'system': [{'type': 'text', 'text': system}],
        'messages': [{'role': 'user', 'content': 'Reply with the single word OK.'}],
        'output_config': {'effort': 'low'},
    }
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), method='POST', headers={
        'content-type': 'application/json',
        'x-opencode-session-id': session,
        'anthropic-version': '2023-06-01',
    })
    r = json.load(urllib.request.urlopen(req, timeout=120))
    u = r.get('usage', {})
    print(label, json.dumps(u, ensure_ascii=False), flush=True)
    return u


def main():
    h = heads()
    assert set(h) == {'A', 'B'}, 'не нашёл обе головы в дампах'
    print('A', len(h['A']), hashlib.md5(h['A'].encode()).hexdigest()[:8], '| B', len(h['B']), hashlib.md5(h['B'].encode()).hexdigest()[:8])
    nonce = uuid.uuid4().hex[:12]
    session = 'probe-heads-' + nonce
    # Уникальная метка в НАЧАЛЕ каждой головы: настоящие сессии флота несут те же instructions, и без метки их
    # кэш подогрел бы нашу голову независимо от номера сессии (опыт тогда не различал бы «читает своё» и «читает чужое»).
    # Минимум: ~5000 знаков ≈ 1600 токенов — выше порога записи кэша OpenAI (1024), слово фаундера «минимальная длина».
    h = {k: f'[probe {nonce} head {k}]\n' + v[:int(os.environ.get('HEAD_CHARS','5000'))] for k, v in h.items()}
    print('session', session)
    for i, k in enumerate(['A', 'B', 'A', 'B'], 1):
        call(session, h[k], f'{i}:{k}')
        time.sleep(PAUSE_S)


if __name__ == '__main__':
    main()
