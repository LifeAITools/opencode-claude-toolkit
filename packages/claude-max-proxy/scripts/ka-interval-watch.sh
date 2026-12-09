#!/bin/bash
# ka-interval-watch — сверка шага прогрева Anthropic после перехода на 45 минут (09.12.2026, TG 104132).
# Только чтение журнала. Печатает: интервал между выстрелами одной сессии, доли «прочитано/записано»,
# число выстрелов, которые ПЕРЕКУПИЛИ кэш (запись при выстреле), и холодные записи у настоящих ходов.
# Код выхода 1 — есть выстрелы с записью больше порога (кэш успел умереть между выстрелами).
# Использование: ka-interval-watch.sh [--since "3 hours ago"] [--from-iso 2026-12-09T09:30:00]
set -euo pipefail
SINCE="3 hours ago"; FROM=""
while [ $# -gt 0 ]; do case "$1" in --since) SINCE="$2"; shift 2;; --from-iso) FROM="$2"; shift 2;; *) shift;; esac; done
journalctl --user -u claude-max-proxy.service --since "$SINCE" -o cat | sed 's/\x1b\[[0-9;]*m//g' | grep -E 'KA_FIRE_COMPLETE|KA_DISARM|KA_PARTIAL_REWRITE' | FROM="$FROM" python3 -c '
import sys,re,os,collections,statistics as st
frm=os.environ.get("FROM","")
by=collections.defaultdict(list); fires=0; read=0; write=0; rebuy=[]; dis=collections.Counter(); partial=0
for l in sys.stdin:
    t=re.match(r"(\d+):(\d+):(\d+)",l)
    if not t: continue
    hms="%02d:%02d:%02d"%(int(t[1]),int(t[2]),int(t[3]))
    if frm and hms < frm[11:19]: continue
    sec=int(t[1])*3600+int(t[2])*60+int(t[3])
    if "KA_DISARM" in l:
        m=re.search(r"reason=(\S+)",l); dis[m[1] if m else "?"]+=1; continue
    if "KA_PARTIAL_REWRITE" in l: partial+=1; continue
    s=re.search(r"sessionId=(\S+)",l)[1]; by[s].append(sec)
    m=re.search(r"cacheReadInputTokens\":(\d+),\"cacheCreationInputTokens\":(\d+)",l)
    if m:
        fires+=1; r,w=int(m[1]),int(m[2]); read+=r; write+=w
        if w>50000: rebuy.append((s[:8],r,w))
gaps=sorted((b-a)/60 for v in by.values() for a,b in zip(sorted(v),sorted(v)[1:]) if b>a)
print("выстрелов",fires,"сессий",len(by))
if gaps: print("интервал, мин: медиана %.1f p90 %.1f макс %.1f (n=%d)"%(st.median(gaps),gaps[int(len(gaps)*.9)],gaps[-1],len(gaps)))
tot=read+write; print("прочитано %d, записано %d, доля чтения %.2f%%"%(read,write,100*read/tot if tot else 0))
print("выстрелов с перекупкой кэша (запись >50k):",len(rebuy)); [print("  ",x) for x in rebuy[:10]]
print("снятия прогрева:",dict(dis),"| частичные перезаписи:",partial)
sys.exit(1 if rebuy else 0)'
