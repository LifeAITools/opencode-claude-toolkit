"""Reserve an idle proxy for the immediately following systemd restart."""
import http.client
import json
import sys
import time


def reserve(pid, timeout=300, connect=http.client.HTTPConnection):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        conn = connect('127.0.0.1', 5050, timeout=3)
        try:
            conn.request('POST', '/admin/prepare-restart', headers={'X-Proxy-Pid': str(pid)})
            response = conn.getresponse()
            body = response.read(1024)
            if response.status == 200 and json.loads(body) == {'pid': pid, 'idle': True}:
                return
            # A missing endpoint or a replacement PID must never authorize a
            # restart. Only contention on this exact process is retryable.
            if response.status != 423:
                raise RuntimeError(f'proxy did not confirm idle state (HTTP {response.status})')
        finally:
            conn.close()
        time.sleep(0.5)
    raise TimeoutError('proxy still busy, restart cancelled')


if __name__ == '__main__':
    reserve(int(sys.argv[1]))
