"""Curated candidate feeds for Sofia World Intelligence.

Candidates are intentionally disabled until an operator has verified live
availability, response format, freshness, and publisher ownership.
"""
from __future__ import annotations

from dataclasses import dataclass

from .world_intelligence import IntelligenceSource


@dataclass(frozen=True, slots=True)
class SourceCandidate:
    source: IntelligenceSource
    homepage_url: str
    category: str
    review_note: str


# These endpoints are candidates sourced from public feed directories and
# domain-specific references. Their presence here is not a live health check.
# Keep them disabled by default; operators must run a feed probe and review
# provenance before enabling them in a production deployment.
_CANDIDATES: tuple[SourceCandidate, ...] = (
    SourceCandidate(
        IntelligenceSource(
            source_id="openai-news", name="OpenAI News",
            feed_url="https://openai.com/news/rss.xml", allowed_host="openai.com",
            topics=("ai", "model", "agent", "research", "safety"), enabled=False,
        ),
        "https://openai.com/news/", "frontier-lab",
        "Candidate endpoint on the publisher's own domain; live probe required.",
    ),
    SourceCandidate(
        IntelligenceSource(
            source_id="deepmind-blog", name="Google DeepMind Blog",
            feed_url="https://deepmind.google/blog/rss.xml", allowed_host="deepmind.google",
            topics=("ai", "gemini", "agent", "research", "robotics"), enabled=False,
        ),
        "https://deepmind.google/discover/blog/", "frontier-lab",
        "Candidate endpoint on the publisher's own domain; live probe required.",
    ),
    SourceCandidate(
        IntelligenceSource(
            source_id="huggingface-blog", name="Hugging Face Blog",
            feed_url="https://huggingface.co/blog/feed.xml", allowed_host="huggingface.co",
            topics=("open model", "llm", "agent", "transformer", "dataset"), enabled=False,
        ),
        "https://huggingface.co/blog", "open-source",
        "Candidate endpoint on the publisher's own domain; live probe required.",
    ),
    SourceCandidate(
        IntelligenceSource(
            source_id="arxiv-cs-ai", name="arXiv cs.AI",
            feed_url="https://rss.arxiv.org/rss/cs.AI", allowed_host="rss.arxiv.org",
            topics=("artificial intelligence", "agent", "reasoning", "learning"), enabled=False,
        ),
        "https://arxiv.org/list/cs.AI/recent", "research",
        "Official arXiv RSS endpoint; validate current availability and feed shape.",
    ),
    SourceCandidate(
        IntelligenceSource(
            source_id="google-research-blog", name="Google Research Blog",
            feed_url="https://research.google/blog/rss/", allowed_host="research.google",
            topics=("ai", "machine learning", "research", "robotics"), enabled=False,
        ),
        "https://research.google/blog/", "research",
        "Candidate endpoint on the publisher's own domain; live probe required.",
    ),
)


def list_source_candidates() -> tuple[SourceCandidate, ...]:
    """Return immutable source candidates; none are enabled implicitly."""
    return _CANDIDATES


def build_candidate_sources(*, include_disabled: bool = True) -> tuple[IntelligenceSource, ...]:
    """Build source records without silently activating any candidate."""
    sources = tuple(candidate.source for candidate in _CANDIDATES)
    if include_disabled:
        return sources
    return tuple(source for source in sources if source.enabled)
