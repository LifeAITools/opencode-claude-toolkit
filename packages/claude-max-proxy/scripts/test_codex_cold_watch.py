import json
import tempfile
import subprocess
import codex_attribution as attribution
import unittest
from pathlib import Path
import codex_cold_watch as watch


class WatchTest(unittest.TestCase):
    def test_previous_root_exact_bytes(self):
        from codex_quality import previous_roots
        from hashlib import sha256
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / 'proxy-body-dumps'
            folder.mkdir()
            rows, owners = [], {}
            for n, sid in enumerate(['old','child','overlap','new']):
                raw = json.dumps(dict(input=['текст' + sid], instructions='общие'), ensure_ascii=False).encode()
                name = f'proxy-no-port-00-{n}'
                (folder / (name + '.json')).write_bytes(raw)
                owners[sid] = dict(binding='forge',kind='child' if sid == 'child' else 'root')
                rows.append(dict(sessionId=sid, model='astra', at=f'1970-01-01T00:00:0{n}Z', cachedIn=0,
                                 freshIn=20, cache=dict(snapshot=dict(file=name, sha256=sha256(raw).hexdigest()))))
            report = dict(firstTurns=[dict(sessionId='new',kind='root',at=rows[-1]['at'])])
            def check():
                previous_roots(root, report, rows, dict(sessions={'new':1500}), owners)
                return report['firstTurns'][0]['previousRoot']
            result = check()
            self.assertEqual(result['sessionId'], 'old')
            self.assertEqual(result['bytes']['inputPrefixBytes'],len('["текст'.encode()))
            self.assertTrue(result['bytes']['sameInstructions'])
            attribution.store(root / 'codex-cache-quality.json', report)
            (folder / 'proxy-no-port-00-0.json').unlink()
            self.assertEqual(check(),result)

    def test_bucket_load_and_maximum(self):
        from codex_quality import bucket_check
        def c(bucket, length, at=999999, affinity=0):
            return dict(bucket=bucket, id='id', prefixBytes=length, exact=False, affinity=affinity, at=at)
        def check(loads, candidates, name='shared:sol:head:1'):
            view = dict(at=1000000, cap=10, selected=1, loads=loads, candidates=candidates)
            return bucket_check(view, name, {'id': 'neighbor'})['result']
        pair = [c(0, 512), c(1, 256)]
        # On v3 identical role text must not buy an extra byte of history.
        twins = [dict(c(0, 0), ageBand=2, inputPrefixBytes=100, sameInstructions=True, exact=True),
                 dict(c(1, 0), ageBand=2, inputPrefixBytes=101, sameInstructions=False)]
        self.assertEqual(check([1, 1], twins), 'best_available')
        twins[1]['inputPrefixBytes'] = 100
        self.assertEqual(check([1, 1], twins), 'better_available')
        view = dict(at=1000000, cap=10, selected=1, loads=[0,0], candidates=pair,
                    pressure=[dict(projected=17),dict(projected=3)])
        self.assertEqual(bucket_check(view, 'shared:sol:head:1', {})['result'], 'better_at_capacity')
        view.update(selected=0, reserved=True)
        self.assertEqual(bucket_check(view, 'shared:sol:head:0', {})['result'], 'best_available')
        self.assertEqual(check([0, 0], pair), 'better_available')
        self.assertEqual(check([10, 0], pair), 'better_at_capacity')
        self.assertEqual(check([0, 10], pair), 'load_violation')
        self.assertEqual(check([11, 10], pair), 'better_at_capacity')
        self.assertEqual(check([0, 0], [c(0, 512, -800000)]), 'no_recent_bucket')
        self.assertEqual(check([2, 1], [c(0, 256), c(1, 256, affinity=2)]), 'best_available')
        self.assertEqual(check([2, 1], pair, 'shared:sol:head:0'), 'binding_mismatch')

    def test_packer_checks_only_birth_and_no_text(self):
        from codex_quality import packer_checks
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / '.claude-local'
            folder = root.parent / '.dsh' / 'head-prints' / 'packer'
            folder.mkdir(parents=True)
            row = dict(kind='decision', mode='apply', time=90, session='s', outcome='followed-best-print',
                       best=dict(session='n', sharedBytes=123), candidates=[dict(sharedBytes=234, text='private')])
            (folder / 'packer-decisions-day.jsonl').write_text(json.dumps(row))
            report = dict(firstTurns=[dict(sessionId='s', at='2020-01-01T00:00:00Z')])
            packer_checks(root, report, {'sessions': {'s': 100}}, {'n': {'kind': 'root'}})
            self.assertEqual(report['packerResults'], {'longer_logged': 1})
            self.assertEqual(report['firstTurns'][0]['packer']['neighborKind'], 'root')
            self.assertNotIn('private', json.dumps(report))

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
