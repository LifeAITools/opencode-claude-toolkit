import json
import tempfile
import unittest
from hashlib import sha256
from pathlib import Path
from codex_quality import startup_receipts, stamp, break_facts


class StartupTest(unittest.TestCase):
    def test_selected_neighbour_and_missing_counter(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            folder = root / 'proxy-body-dumps'
            folder.mkdir()
            rows = []
            for index, name in enumerate(('selected', 'other', 'owner')):
                raw = json.dumps(dict(input=['общая', name], instructions='instructions'), ensure_ascii=False).encode()
                ref = dict(file=f'proxy-no-port-00-{index}', sha256=sha256(raw).hexdigest())
                (folder / (ref['file'] + '.json')).write_bytes(raw)
                rows.append(dict(sessionId=name, at=f'2026-12-15T12:19:0{index}Z',
                                 cache=dict(snapshot=ref, accountHash='account')))
            row = rows[-1]
            winner = dict(id=sha256(b'selected').hexdigest()[:32], sha256=rows[0]['cache']['snapshot']['sha256'])
            row.update(placement=dict(winner=winner), cacheCounter='reported', cachedIn=0,
                       forecast=dict(read=120, messageBytes=27), approved=True)
            report = dict(firstTurns=[dict(sessionId='owner', at=row['at'])])
            end = stamp(row['at']) + 1
            startup_receipts(root, report, rows, end)
            result = report['firstTurns'][0]['startup']
            self.assertEqual(result['selectedSession'], 'selected')
            self.assertTrue(result['verified']['sameInstructions'])
            self.assertEqual(result['result'], 'miss_with_overlap')
            self.assertEqual(result['delta'], -120)
            self.assertNotIn('общая', json.dumps(report, ensure_ascii=False))
            (root / 'codex-cache-quality.json').write_text(json.dumps(report))
            (folder / (ref['file'] + '.json')).unlink()
            row['cacheCounter'] = 'missing'
            startup_receipts(root, report, rows, end)
            result = report['firstTurns'][0]['startup']
            self.assertEqual(result['result'], 'unknown')
            self.assertIsNone(result['reportedRead'])
            self.assertTrue(result['verified']['sameInstructions'])
            winner['sha256'] = '0' * 64
            startup_receipts(root, report, rows, end)
            self.assertNotIn('verified', report['firstTurns'][0]['startup'])

    def test_tail_change_not_full_rewrite(self):
        change = break_facts(dict(oldInputBytes=341102, inputBytes=344181, inputPrefixBytes=340976,
                                  sameKey=True, sameInstructions=True, sameTools=True))
        self.assertEqual(change['replacedBytes'], 126)
        self.assertEqual(change['growthBytes'], 3079)
        self.assertEqual(change['changed'], [])
        self.assertIsNone(break_facts(dict(inputBytes=10)))

    def test_keepalive_tail_only_at_verified_snapshot_boundary(self):
        from codex_quality import warm_tail
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            folder = root / 'proxy-body-dumps'
            folder.mkdir()
            marker = dict(type='message', role='user', content=[dict(type='input_text',
                          text='keepalive: прогрев префикса, отвечать не нужно')])
            raw = json.dumps(dict(input=['before', marker]), ensure_ascii=False).encode()
            name = 'proxy-no-port-00-0'
            path = folder / (name + '.json')
            path.write_bytes(raw)
            row = dict(cache=dict(inputBytes=1000, snapshot=dict(file=name, sha256=sha256(raw).hexdigest())))
            match = dict(oldInputBytes=1000, inputPrefixBytes=874)
            self.assertTrue(warm_tail(root, row, match))
            self.assertFalse(warm_tail(root, row, dict(match, inputPrefixBytes=700)))
            path.write_bytes(raw + b' ')
            self.assertFalse(warm_tail(root, row, match))
