import unittest
from codex_reuse import assess, scenarios


def history():
    keys = dict(sameKey=True, sameInstructions=True, sameTools=True, sameChoice=True, sameReasoning=True)
    rows = []
    for i, size in enumerate([100, 200, 300, 400, 553, 553]):
        prior = rows[-1]['cache']['inputBytes'] if rows else 0
        cache = dict(inputBytes=size, phase='append' if rows else 'first',
                     headDigest='h', accountHash='a', bindingHash='b', choiceHash='c',
                     snapshot={'sha256':str(i)}, match=dict(keys, oldInputBytes=prior,
                         inputPrefixBytes=prior, inputBytes=size))
        rows.append(dict(at=str(i), cache=cache, model='astra', cacheCounter='reported',
                         freshIn=25, cachedIn=10+i*20))
    return rows, dict(at='6', idleMs=1200, reason='history_changed',
                      match=dict(keys, oldInputBytes=553, inputPrefixBytes=427, inputBytes=600))


class ReuseTest(unittest.TestCase):
    def test_confirmed_ancestor_and_no_lookahead(self):
        rows, block = history()
        result = assess(rows+[dict(at='7')], block, 1800)
        self.assertEqual(result['addedBytes'], 200)
        self.assertEqual(result['cleanBytes'], 400)
        self.assertEqual(result['addedTokensEstimate'], 40)
        self.assertEqual(result['medianGap'], 5)
        self.assertEqual(result['samples'], 3)
        self.assertEqual(result['scenarios']['repeatInitialRead']['warmFresh'], 45)
        self.assertTrue(result['scenarios']['repeatInitialRead']['cleanEvenIfWarm'])
        self.assertFalse(assess(rows, dict(block, idleMs=1800000), 1800)['localWindowAtStop'])

    def test_changed_scope_or_missing_counter_no_forecast(self):
        rows, block = history()
        for key in ('sameInstructions','sameTools','sameKey','sameReasoning','sameChoice'):
            self.assertIsNone(assess(rows, dict(block, match=dict(block['match'], **{key:False})), 1800))
        rows[-1]['cacheCounter']='missing'
        self.assertIsNone(assess(rows, block, 1800))
        rows, block = history()
        rows[-2]['cache']['accountHash']='other'
        self.assertIsNone(assess(rows, block, 1800))

    def test_break_even_accounts_for_recovery_and_future_savings(self):
        self.assertEqual(scenarios(100, 20, 40)['breakEvenPct'], 75)
        self.assertEqual(scenarios(100, 20, 40, recovery=20)['breakEvenPct'], 50)
        self.assertTrue(scenarios(100, 20, 40, later_savings=21)['cleanEvenIfWarm'])
        self.assertTrue(scenarios(100, 20, 40, recovery=61)['reuseEvenIfCold'])
        self.assertIsNone(scenarios(20, 20, 40))
