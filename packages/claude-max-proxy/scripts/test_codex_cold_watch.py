import json
import tempfile
import subprocess
import codex_attribution as attribution
import unittest
from pathlib import Path
import codex_cold_watch as watch


class WatchTest(unittest.TestCase):
    def test_quality_at_birth_and_continuation(self):
        from codex_quality import quality, stamp
        def row(sid, seconds, cached, first=False, account='a'):
            return dict(sessionId=sid, at=f'2026-12-14T08:00:{seconds:02d}Z', model='sol',
                        toolsHash='tools', instrHash='instr', cacheArm='shared',
                        cache=dict(accountHash=account, risk=['first_turn'] if first else []),
                        cachedIn=cached, freshIn=20000 - cached)
        start = stamp(row('s', 0, 0)['at'])
        rows = [row('older', 1, 15000), row('other', 2, 15000, account='b'),
                row('overlap', 5, 15000), row('s', 6, 0, True), row('s', 7, 1000)]
        for bucket, result in [('one', 'same_bucket_miss'), ('two', 'different_bucket_review_load')]:
            births = dict(sessions={'s': (start + 4) * 1000},
                          names=dict(older='one', other='two', overlap='two', s=bucket))
            report = quality(rows, births, {}, start + 10)
            self.assertEqual(report['firstResults'], {result: 1})
            self.assertEqual(report['firstTurns'][0]['neighbor'], 'older')
            self.assertEqual(report['continuationSignals'], {'low_previous_prefix_reuse': 1})

    def test_session_origin_survives_child_disposal(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / '.claude-local'
            root.mkdir()
            dsh = root.parent / '.dsh'
            for sid in ['parent', 'child']:
                folder = dsh / 'sessions' / 'project' / sid
                folder.mkdir(parents=True)
                row = dict(type='session', id=sid, cwd='/project', agentPreset='validator')
                if sid == 'child':
                    row.update(origin='subagent', parentSession='parent')
                content = (json.dumps(row) + '\nprivate message').encode()
                subprocess.run(['zstd', '-q', '-o', str(folder / 'session.v4.jsonl.zstd')], input=content, check=True)
            (dsh / 'fleet-sessions.json').write_text(json.dumps({'owner': {'sessionId': 'parent'}}))
            result = attribution.owners(root, {'child'})
            self.assertEqual(result['child']['binding'], 'owner')
            self.assertEqual(result['child']['kind'], 'child')
            self.assertEqual(result['parent']['kind'], 'root')
            self.assertNotIn('private message', json.dumps(result))
            (dsh / 'sessions').rename(dsh / 'archived')
            self.assertEqual(attribution.owners(root, {'child'}), result)

    def test_idle_and_changed_heads(self):
        prev = dict(at='2026-12-14T09:23:12+02:00', model='sol', toolsHash='a', instrHash='b')
        row = dict(prev, at='2026-12-14T09:59:41+02:00', instrHash='c')
        self.assertEqual(attribution.explain(row, prev, None)['possibleCauses'], ['instructions_changed', 'idle'])

    def test_retries_do_not_inflate_blocked_session_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            row = dict(sessionId='s', decision='blocked', at=watch.local(watch.DEPLOY), reason='idle')
            path = root / 'codex-cold-decisions.jsonl'
            path.write_text((json.dumps(row) + '\n') * 2 + json.dumps(dict(row, decision='approved')))
            result = watch.decisions(root, watch.DEPLOY, watch.DEPLOY + 1)
            self.assertEqual(result, dict(blockedRequests=2, blockedSessions=1, approvedRequests=1,
                                          blockReasons={'idle': 2}))

    def test_limit_and_partial_read(self):
        self.assertIsNone(watch.classify(49999, 0))
        self.assertEqual(watch.classify(50000, 0), 'cold')
        self.assertEqual(watch.classify(50000, 500000), 'partial')
        self.assertEqual(watch.classify(25001, 24999), 'partial')
        self.assertIsNone(watch.classify(25000, 25000))
        self.assertIsNone(watch.classify(3000, 590000))

    def test_backfill_overlap_and_missing_ledger_entry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'codex-sessions.json').write_text('{}')
            usage = root / 'codex-usage'
            usage.mkdir()
            t = watch.DEPLOY + 10
            row = dict(at=watch.local(t), model='sol', sessionId='s', freshIn=51000, cachedIn=0)
            (usage / 'codex-usage-unknown.jsonl').write_text(json.dumps(row) + '\n')
            def journal(start, end):
                return [(t + 0.1, 's', 'sol', 51000, 0), (t + 1, 'other', 'sol', 60000, 1000)]
            for delta in [3, 5]:
                watch.monitor(root, t + delta, journal)
            events = [json.loads(line) for line in (root / 'codex-cold-cases.jsonl').read_text().splitlines()]
            self.assertEqual([e['source'] for e in events], ['both', 'journal'])
            self.assertEqual(json.loads((root / 'codex-cold-report.json').read_text())['newCases'], 0)


if __name__ == '__main__':
    unittest.main()
