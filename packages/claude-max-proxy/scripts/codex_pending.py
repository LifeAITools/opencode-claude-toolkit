"""Count unfinished Codex streams in one proxy process's journal."""
import collections
import re
import subprocess
import sys
import time


def pending(rows):
    opened = collections.Counter()
    for line in rows.splitlines():
        line = re.sub(r'\x1b\[[0-9;]*m', '', line)
        event = re.search(r'\b(INFO|ERROR|WARN)\s+CODEX_(REQUEST|COMPLETE|ABORTED|ERROR)\b(.*)', line)
        if not event:
            if re.search(r'\bCODEX_REQUEST\s+sessionId=', line):
                raise ValueError('Unrecognized Codex request format')
            continue
        level, kind, tail = event.groups()
        # Errors carry free-form text before the structured fields. A WARN
        # (e.g. snapshot write failed) is never a terminal stream event.
        if kind == 'ERROR' and level != 'ERROR':
            continue
        ids = re.findall(r'(?:^|\s)sessionId=(\S+)', tail)
        if not ids:
            if kind == 'REQUEST':
                raise ValueError('Codex request missing session id')
            continue
        sid = ids[-1]
        opened[sid] = max(0, opened[sid] + (1 if kind == 'REQUEST' else -1))
    return sum(opened.values())


if __name__ == '__main__':
    deadline = time.monotonic() + 300
    while True:
        rows = subprocess.check_output(['journalctl', '--user', '-u', 'claude-max-proxy.service',
            '_PID=' + sys.argv[1], '--since', '-1 hour', '--no-pager', '-o', 'cat'], text=True)
        if not pending(rows):
            print('Codex streams pending in journal: 0')
            break
        if time.monotonic() > deadline:
            sys.exit('Codex requests still pending. Service was not restarted.')
        time.sleep(0.5)
