"""Exercise the identity attached to Hermes usage events for custom providers."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'packages/server/src/modules/hermes/services/bridge/python'))
import bridge_pool


class UsageProviderIdentityTests(unittest.TestCase):
    def identity(self, selected, provider='custom', **agent):
        pool = bridge_pool.AgentPool.__new__(bridge_pool.AgentPool)
        pool._sessions = {'session': SimpleNamespace(agent=SimpleNamespace(**agent), config={'provider': selected})}
        events = []
        pool._append_event = lambda session_id, event: events.append(event)
        pool._post_api_request_usage_hook(session_id='session', usage={'input_tokens': 1}, provider=provider)
        self.assertEqual(events[0]['provider'], provider)
        return events[0]['provider_identity']

    def test_primary_request_uses_the_selected_provider(self):
        self.assertEqual(self.identity('custom:primary', requested_provider='custom', _fallback_activated=False), 'custom:primary')

    def test_fallback_request_uses_its_own_provider(self):
        self.assertEqual(self.identity('custom:primary', requested_provider='custom:alternate', _fallback_activated=True), 'custom:alternate')

    def test_unnamed_fallback_and_unknown_state_stay_unidentified(self):
        self.assertIsNone(self.identity('custom:primary', requested_provider='custom', _fallback_activated=True))
        self.assertIsNone(self.identity('custom:primary'))

    def test_builtin_providers_are_never_used_as_an_alias(self):
        self.assertIsNone(self.identity('deepseek', requested_provider='custom', _fallback_activated=False))
        self.assertIsNone(self.identity('custom:primary', provider='deepseek', _fallback_activated=False))


if __name__ == '__main__':
    unittest.main()
