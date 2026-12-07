#!/usr/bin/env python3
# PreToolUse: разрешить запись только внутри /tmp/agy-hook-probe/ws, всё остальное deny; журнал всех вызовов в log.jsonl
import sys, json, os
d = json.load(sys.stdin)
tc = d.get('toolCall', {}); name = tc.get('name'); args = tc.get('args', {})
open('/tmp/agy-hook-probe/log.jsonl','a').write(json.dumps({'name':name,'args':args,'cwd':d.get('cwd'),'event':d.get('hookEventName')}, ensure_ascii=False)+'\n')
ROOT = '/tmp/agy-hook-probe/ws'
paths = [str(v) for k,v in args.items() if isinstance(v,str) and ('path' in k.lower() or 'file' in k.lower() or 'target' in k.lower())]
if name in ('write_to_file','replace_file_content','multi_replace_file_content','create_file','edit_file','write_file') or any(x in (name or '') for x in ('write','replace','edit','create')):
    for p in paths:
        rp = os.path.realpath(os.path.join(d.get('cwd','/'), p))
        if not (rp == ROOT or rp.startswith(ROOT + '/')):
            print(json.dumps({'decision':'deny','reason':f'запись вне {ROOT} запрещена политикой ({rp})'})); sys.exit(0)
print(json.dumps({'decision':'allow'}))
