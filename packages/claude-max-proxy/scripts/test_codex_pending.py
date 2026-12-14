import unittest
from codex_pending import pending

class StreamTests(unittest.TestCase):
    def test_error_after_prose(self):
        start = '09:25 INFO  CODEX_REQUEST sessionId=a model=astra\n'
        end = '09:25 ERROR CODEX_ERROR provider stream failure: input too long sessionId=a model=astra\n'
        self.assertEqual(pending(start + end), 0)
        self.assertEqual(pending(start + start + end), 1)
        self.assertEqual(pending(start + end.replace('sessionId=a','sessionId=b')), 1)
        self.assertEqual(pending(start + 'WARN CODEX_ERROR confirmed snapshot unavailable sessionId=a'), 1)
        self.assertEqual(pending(start + 'INFO CODEX_ABORTED client aborted sessionId=a'), 0)
        self.assertEqual(pending(start + 'INFO CODEX_COMPLETE sessionId=a'), 0)
        with self.assertRaises(ValueError):
            pending('CODEX_REQUEST sessionId=a')
