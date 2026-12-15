import json
import unittest
from unittest.mock import Mock, patch
from prepare_restart import reserve


class ReservationTests(unittest.TestCase):
    def response(self, status, pid=11):
        conn = Mock()
        conn.getresponse.return_value.status = status
        conn.getresponse.return_value.read.return_value = json.dumps({'pid': pid, 'idle': True}).encode()
        return conn

    @patch('prepare_restart.time.sleep')
    def test_wait_for_idle(self, sleep):
        first, second = self.response(423), self.response(200)
        reserve(11, connect=Mock(side_effect=[first, second]))
        sleep.assert_called_once()
        for conn in [first, second]:
            conn.request.assert_called_once_with('POST', '/admin/prepare-restart', headers={'X-Proxy-Pid': '11'})
            conn.close.assert_called_once()

    def test_never_authorize_on_ambiguous_status(self):
        for status in [401, 404, 409, 500, 200]:
            with self.assertRaises(RuntimeError):
                reserve(11, connect=Mock(return_value=self.response(status, pid=42)))
        with self.assertRaises(TimeoutError):
            reserve(11, timeout=0)
