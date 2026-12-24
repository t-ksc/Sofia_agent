import tempfile
import unittest
from pathlib import Path

from sofia_runtime.agent_identity import (
    AgentMessageError,
    AgentMessageKeyring,
    SQLiteReplayGuard,
    create_agent_message,
    verify_and_consume_agent_message,
)


class AgentIdentityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.guard = SQLiteReplayGuard(str(Path(self.temp.name) / "replay.sqlite3"))
        self.keys = AgentMessageKeyring(
            {"agent-a": {"v1": b"a" * 32}, "agent-b": {"v1": b"b" * 32}},
            {"agent-a": "v1", "agent-b": "v1"},
        )
        self.envelope = create_agent_message(
            keyring=self.keys, tenant_id="tenant-1", army_id="army-1",
            run_id="run-1", sender_id="agent-a", recipient_id="agent-b",
            payload={"summary": "finished"}, now=1000,
        )

    def tearDown(self):
        self.temp.cleanup()

    def verify(self, envelope=None, **overrides):
        return verify_and_consume_agent_message(
            envelope or self.envelope, keyring=self.keys, replay_guard=self.guard,
            expected_tenant_id=overrides.get("tenant", "tenant-1"),
            expected_army_id=overrides.get("army", "army-1"),
            expected_run_id=overrides.get("run", "run-1"),
            recipient_id=overrides.get("recipient", "agent-b"),
            now=overrides.get("now", 1010),
        )

    def test_valid_message_is_verified_and_consumed_once(self):
        self.assertEqual(self.verify(), {"summary": "finished"})
        with self.assertRaisesRegex(AgentMessageError, "replay"):
            self.verify()

    def test_tampering_is_rejected_before_replay_recording(self):
        changed = dict(self.envelope)
        changed["payload"] = {"summary": "forged"}
        with self.assertRaisesRegex(AgentMessageError, "signature"):
            self.verify(changed)
        self.assertEqual(self.verify(), {"summary": "finished"})

    def test_tenant_army_run_and_recipient_are_bound(self):
        for field, value in (("tenant", "tenant-2"), ("army", "army-2"),
                             ("run", "run-2"), ("recipient", "agent-c")):
            with self.subTest(field=field):
                with self.assertRaisesRegex(AgentMessageError, "mismatch"):
                    self.verify(**{field: value})

    def test_expired_message_is_rejected(self):
        with self.assertRaisesRegex(AgentMessageError, "not currently valid"):
            self.verify(now=1200)

    def test_unknown_sender_key_is_rejected(self):
        changed = dict(self.envelope)
        changed["sender_id"] = "agent-unknown"
        with self.assertRaisesRegex(AgentMessageError, "Unknown agent"):
            self.verify(changed)

    def test_key_rotation_keeps_old_verification_key(self):
        rotated = AgentMessageKeyring(
            {"agent-a": {"v1": b"a" * 32, "v2": b"c" * 32},
             "agent-b": {"v1": b"b" * 32}},
            {"agent-a": "v2", "agent-b": "v1"},
        )
        result = verify_and_consume_agent_message(
            self.envelope, keyring=rotated, replay_guard=self.guard,
            expected_tenant_id="tenant-1", expected_army_id="army-1",
            expected_run_id="run-1", recipient_id="agent-b", now=1010,
        )
        self.assertEqual(result, {"summary": "finished"})

    def test_database_persists_replay_across_guard_instances(self):
        self.verify()
        second_guard = SQLiteReplayGuard(str(Path(self.temp.name) / "replay.sqlite3"))
        with self.assertRaisesRegex(AgentMessageError, "replay"):
            verify_and_consume_agent_message(
                self.envelope, keyring=self.keys, replay_guard=second_guard,
                expected_tenant_id="tenant-1", expected_army_id="army-1",
                expected_run_id="run-1", recipient_id="agent-b", now=1010,
            )


    def test_replay_consumption_rolls_back_with_inbox_transaction(self):
        connection = self.guard._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            result = verify_and_consume_agent_message(
                self.envelope, keyring=self.keys, replay_guard=self.guard,
                expected_tenant_id="tenant-1", expected_army_id="army-1",
                expected_run_id="run-1", recipient_id="agent-b", now=1010,
                replay_connection=connection,
            )
            self.assertEqual(result, {"summary": "finished"})
            connection.execute("ROLLBACK")
        finally:
            connection.close()
        # A crash/rollback before the inbox acknowledgement must not burn the nonce.
        self.assertEqual(self.verify(), {"summary": "finished"})


if __name__ == "__main__":
    unittest.main()
