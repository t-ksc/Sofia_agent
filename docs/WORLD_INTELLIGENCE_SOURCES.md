# Sofia World Intelligence — Source Catalogue Review

## Policy

The catalogue is a discovery shortlist, not a claim that each endpoint is currently healthy.
Every candidate is disabled by default. Before enabling a source in production, an operator
must record a dated review covering:

1. Publisher ownership of the feed endpoint.
2. Successful HTTPS response without redirects.
3. RSS/Atom parse compatibility and canonical article links.
4. Freshness of the newest entry and expected publishing cadence.
5. Rate limits, terms, and operational suitability.

A successful HTTP response alone does not establish that an item is true. Sofia stores
publisher provenance and evidence hashes; synthesis must retain links to primary evidence.

## Candidate register

| Source ID | Publisher / scope | Feed endpoint | Status |
| --- | --- | --- | --- |
| `openai-news` | OpenAI news | `https://openai.com/news/rss.xml` | Candidate — disabled |
| `deepmind-blog` | Google DeepMind | `https://deepmind.google/blog/rss.xml` | Candidate — disabled |
| `huggingface-blog` | Hugging Face engineering and open models | `https://huggingface.co/blog/feed.xml` | Candidate — disabled |
| `arxiv-cs-ai` | arXiv cs.AI papers | `https://rss.arxiv.org/rss/cs.AI` | Candidate — disabled |
| `google-research-blog` | Google Research | `https://research.google/blog/rss/` | Candidate — disabled |

## Discovery references

These references help identify likely endpoints. They are not substitutes for the
publisher-ownership and live verification steps above.

- Feeder's AI feed directory and endpoint descriptions:
  https://feeder.co/knowledge-base/rss-content/ai-news-rss-feeds/
- OpenAI developer community discussion identifying the current OpenAI news RSS endpoint:
  https://community.openai.com/t/rss-feed-openai-research-index-rss-feed/1088852

## Activation procedure

1. Run a manual probe from the same network environment used by Sofia.
2. Reject redirects; do not automatically follow a redirect to a new hostname.
3. Confirm exact host, HTTP status, content type, bounded body size, XML parse, and
   canonical HTTPS item URLs.
4. Record reviewer, review timestamp, latest item timestamp, and probe result in the
   deployment's source review record.
5. Only then set the source's `enabled` flag through reviewed configuration.
6. Monitor `checked_at`, `last_success_at`, and `last_error`; disable a source if
   ownership, endpoint behavior, or policy changes.

## Current implementation state

- Candidate definitions are in `python/sofia_runtime/source_catalog.py`.
- All candidate `IntelligenceSource.enabled` values are `false`.
- The SQLite source status table records the last attempt, last error, and last successful
  collection. A failed attempt does not erase the previous success timestamp.
- No automatic page scraping, mirror feeds, or unreviewed third-party feeds are enabled.
