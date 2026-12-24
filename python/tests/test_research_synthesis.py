from __future__ import annotations

import json

import pytest

from sofia_runtime.research_synthesis import ResearchSynthesizer
from sofia_runtime.world_intelligence import IntelligenceItem


def make_item(item_id: str = "evidence-1", title: str = "AI agent release") -> IntelligenceItem:
    return IntelligenceItem(
        item_id=item_id, source_id="source-a", source_name="Publisher A",
        title=title, url="https://example.org/article", summary="Publisher-reported summary",
        published_at=None, retrieved_at="2026-12-24T00:00:00+00:00",
        topics=("agent",), relevance=0.5, evidence_hash="a" * 64,
    )


class FakeProvider:
    def __init__(self, response: str | Exception):
        self.response = response
        self.messages = None

    async def complete(self, messages, *, temperature=0.2, max_tokens=4096):
        self.messages = messages
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


@pytest.mark.asyncio
async def test_synthesis_accepts_only_citations_from_supplied_evidence():
    provider = FakeProvider(json.dumps({
        "claims": [{
            "statement": "มีการเผยแพร่ข่าวเกี่ยวกับ AI agent",
            "kind": "fact",
            "evidence_ids": ["evidence-1"],
            "uncertainty": "ยังไม่ได้ตรวจสอบข้อเท็จจริงจากแหล่งอิสระ",
        }],
        "disagreements": [],
    }))
    result = await ResearchSynthesizer(provider).synthesize([make_item()])
    assert result.status == "complete"
    assert result.claims[0].evidence_ids == ("evidence-1",)
    assert "untrusted quoted data" in provider.messages[0]["content"]


@pytest.mark.asyncio
async def test_synthesis_rejects_unknown_citation_and_falls_back_to_evidence():
    provider = FakeProvider(json.dumps({
        "claims": [{
            "statement": "Unsupported",
            "kind": "fact",
            "evidence_ids": ["not-in-input"],
            "uncertainty": "",
        }],
        "disagreements": [],
    }))
    result = await ResearchSynthesizer(provider).synthesize([make_item()])
    assert result.status == "degraded"
    assert result.claims[0].evidence_ids == ("evidence-1",)
    assert result.provider_error == "ResearchSynthesisError"


@pytest.mark.asyncio
async def test_synthesis_preserves_conflicting_claims_and_categories():
    provider = FakeProvider(json.dumps({
        "claims": [
            {"statement": "แหล่งหนึ่งรายงานว่าเพิ่มขึ้น", "kind": "fact",
             "evidence_ids": ["evidence-1"], "uncertainty": ""},
            {"statement": "อาจเพิ่มขึ้นต่อ", "kind": "forecast",
             "evidence_ids": ["evidence-1"], "uncertainty": "เป็นการคาดการณ์"},
        ],
        "disagreements": [{"statement": "หลักฐานจากแหล่งต่าง ๆ ยังไม่สอดคล้องกัน",
                            "evidence_ids": ["evidence-1"]}],
    }))
    result = await ResearchSynthesizer(provider).synthesize([make_item()])
    assert [claim.kind for claim in result.claims] == ["fact", "forecast"]
    assert result.disagreements


@pytest.mark.asyncio
async def test_provider_failure_does_not_erase_evidence():
    provider = FakeProvider(RuntimeError("provider unavailable"))
    result = await ResearchSynthesizer(provider).synthesize([make_item()])
    assert result.status == "degraded"
    assert result.evidence_count == 1
    assert result.claims[0].statement.startswith("AI agent release")
    assert result.claims[0].evidence_ids == ("evidence-1",)


@pytest.mark.asyncio
async def test_empty_evidence_does_not_call_provider():
    provider = FakeProvider(RuntimeError("must not be called"))
    result = await ResearchSynthesizer(provider).synthesize([])
    assert result.status == "empty"
    assert result.evidence_count == 0


@pytest.mark.asyncio
async def test_synthesis_rejects_uncited_disagreement():
    provider = FakeProvider(json.dumps({
        "claims": [],
        "disagreements": [{
            "statement": "แหล่งข้อมูลขัดแย้งกัน",
            "evidence_ids": ["unknown-evidence"],
        }],
    }))
    result = await ResearchSynthesizer(provider).synthesize([make_item()])
    assert result.status == "degraded"
    assert result.claims[0].evidence_ids == ("evidence-1",)
    assert result.provider_error == "ResearchSynthesisError"
