import json
import tempfile
import unittest
from pathlib import Path
import codex_cold_watch as watch


class WatchTest(unittest.TestCase):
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
