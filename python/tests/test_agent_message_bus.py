import base64
import json
import sqlite3
import tempfile
from unittest.mock import patch
import unittest
from pathlib import Path

from sofia_runtime.agent_identity import AgentMessageError, AgentMessageKeyring
from sofia_runtime.agent_message_bus import SQLiteAgentMessageBus, keyring_from_json


class AgentMessageBusTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.database = str(Path(self.temp.name) / "messages.sqlite3")
        self.keyring = AgentMessageKeyring(
            {"agent-a": {"v1": b"a" * 32}, "agent-b": {"v1": b"b" * 32}},
            {"agent-a": "v1", "agent-b": "v1"},
        )
        self.bus = SQLiteAgentMessageBus(self.database, self.keyring)

    def tearDown(self):
        self.temp.cleanup()

    def send(self):
        return self.bus.send(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
            payload={"summary": "finished"}, idempotency_key="step-1",
        )

    def test_message_is_durable_authenticated_and_delivered_once(self):
        message_id = self.send()
        second_process = SQLiteAgentMessageBus(self.database, self.keyring)
        messages = second_process.receive(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
        )
        self.assertEqual(messages, [{
            "message_id": message_id, "payload": {"summary": "finished"},
        }])
        self.assertEqual(second_process.receive(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
        ), [])

    def test_send_is_idempotent_for_same_handoff(self):
        first = self.send()
        second = self.send()
        self.assertEqual(first, second)
        received = self.bus.receive(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
        )
        self.assertEqual(len(received), 1)

    def test_idempotency_key_cannot_be_reused_for_different_payload(self):
        first = self.send()
        with self.assertRaisesRegex(AgentMessageError, "different message"):
            self.bus.send(
                tenant_id="tenant-1", army_id="army-1", run_id="run-1",
                sender_id="agent-a", recipient_id="agent-b",
                payload={"summary": "different content"}, idempotency_key="step-1",
            )
        received = self.bus.receive(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
        )
        self.assertEqual([item["message_id"] for item in received], [first])
        self.assertEqual(received[0]["payload"]["summary"], "finished")

    def test_wrong_tenant_army_run_or_recipient_cannot_read_message(self):
        self.send()
        for values in (
            {"tenant_id": "tenant-2"},
            {"army_id": "army-2"},
            {"run_id": "run-2"},
            {"recipient_id": "agent-a"},
            {"sender_id": "agent-b"},
        ):
            with self.subTest(values=values):
                result = self.bus.receive(
                    tenant_id=values.get("tenant_id", "tenant-1"),
                    army_id=values.get("army_id", "army-1"),
                    run_id=values.get("run_id", "run-1"),
                    sender_id=values.get("sender_id", "agent-a"),
                    recipient_id=values.get("recipient_id", "agent-b"),
                )
                self.assertEqual(result, [])

    def test_database_sender_column_cannot_override_signed_sender(self):
        self.send()
        import sqlite3
        with sqlite3.connect(self.database) as db:
            db.execute(
                "UPDATE sofia_agent_messages SET sender_id=?",
                ("agent-b",),
            )
        self.assertEqual(self.bus.receive(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-b", recipient_id="agent-b",
        ), [])

    def test_keyring_secret_loader_accepts_base64_and_rejects_unknown_fields(self):
        encoded = base64.b64encode(b"x" * 32).decode("ascii")
        loaded = keyring_from_json(json.dumps({
            "agents": {
                "agent-a": {"active_key_id": "v1", "keys": {"v1": encoded}},
            },
        }))
        self.assertEqual(loaded.signing_key("agent-a"), ("v1", b"x" * 32))
        with self.assertRaises(AgentMessageError):
            keyring_from_json(json.dumps({"agents": {}, "unexpected": True}))

    def test_corrupt_stored_envelope_fails_closed(self):
        self.send()
        import sqlite3
        with sqlite3.connect(self.database) as db:
            db.execute(
                "UPDATE sofia_agent_messages SET envelope_json=?",
                ('{"message_id":"forged"}',),
            )
        self.assertEqual(self.bus.receive(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
        ), [])

    def test_quarantined_message_does_not_block_later_valid_handoff(self):
        self.send()
        import sqlite3
        with sqlite3.connect(self.database) as db:
            db.execute(
                "UPDATE sofia_agent_messages SET envelope_json=?",
                ('{"message_id":"forged"}',),
            )
        self.bus.send(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
            payload={"summary": "valid later report"}, idempotency_key="step-2",
        )
        messages = self.bus.receive(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
        )
        self.assertEqual(len(messages), 1)
        self.assertEqual(messages[0]["payload"]["summary"], "valid later report")


    def test_delivered_receipt_can_be_recovered_without_replaying_nonce(self):
        message_id = self.send()
        first = self.bus.receive(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
        )
        self.assertEqual(first[0]["message_id"], message_id)
        recovered = self.bus.recover_delivered(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b", message_id=message_id,
        )
        self.assertEqual(recovered, {
            "message_id": message_id,
            "payload": {"summary": "finished"},
            "recovered": True,
        })
        self.assertEqual(self.bus.receive(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
        ), [])

    def test_recovery_requires_exact_scope_and_existing_delivery_receipt(self):
        message_id = self.send()
        self.assertIsNone(self.bus.recover_delivered(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b", message_id=message_id,
        ))
        self.bus.receive(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
        )
        self.assertIsNone(self.bus.recover_delivered(
            tenant_id="tenant-2", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b", message_id=message_id,
        ))
        self.assertIsNone(self.bus.recover_delivered(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-a", message_id=message_id,
        ))

    def test_recovery_remains_bound_to_original_delivery_after_expiry(self):
        with patch("time.time", return_value=100):
            message_id = self.bus.send(
                tenant_id="tenant-1", army_id="army-1", run_id="run-1",
                sender_id="agent-a", recipient_id="agent-b",
                payload={"summary": "accepted before expiry"},
                idempotency_key="short-lived", ttl_seconds=1,
            )
            delivered = self.bus.receive(
                tenant_id="tenant-1", army_id="army-1", run_id="run-1",
                sender_id="agent-a", recipient_id="agent-b",
            )
        self.assertEqual(delivered[0]["message_id"], message_id)
        # A later inbox delivery must not prune the expired message's recovery receipt.
        with patch("time.time", return_value=200):
            self.bus.send(
                tenant_id="tenant-1", army_id="army-1", run_id="run-1",
                sender_id="agent-a", recipient_id="agent-b",
                payload={"summary": "later message"}, idempotency_key="later",
            )
            self.bus.receive(
                tenant_id="tenant-1", army_id="army-1", run_id="run-1",
                sender_id="agent-a", recipient_id="agent-b",
            )
        recovered = self.bus.recover_delivered(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b", message_id=message_id,
        )
        self.assertEqual(recovered["payload"], {"summary": "accepted before expiry"})

    def test_recovery_rejects_modified_signed_envelope(self):
        message_id = self.send()
        self.bus.receive(
            tenant_id="tenant-1", army_id="army-1", run_id="run-1",
            sender_id="agent-a", recipient_id="agent-b",
        )
        with sqlite3.connect(self.database) as db:
            row = db.execute(
                "SELECT envelope_json FROM sofia_agent_messages WHERE message_id=?",
                (message_id,),
            ).fetchone()
            envelope = json.loads(row[0])
            envelope["payload"] = {"summary": "tampered"}
            db.execute(
                "UPDATE sofia_agent_messages SET envelope_json=? WHERE message_id=?",
                (json.dumps(envelope), message_id),
            )
        with self.assertRaisesRegex(AgentMessageError, "signature"):
            self.bus.recover_delivered(
                tenant_id="tenant-1", army_id="army-1", run_id="run-1",
                sender_id="agent-a", recipient_id="agent-b", message_id=message_id,
            )


if __name__ == "__main__":
    unittest.main()
