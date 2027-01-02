# Overlap progressive FTS5 retrieval with HTTP query embedding

[简体中文](2027-01-02-progressive-lexical-overlap.zh-CN.md) · [Terms](2027-01-02-progressive-lexical-overlap.terms.yaml)

**Status:** implemented
**Approved:** explicit
**Relates to:** [HTTP cold search](2027-01-01-http-cold-backfill.md)

## Problem

Waiting for the query vector delays the primary FTS5 scan. Running only
lexical top K early loses BM25 scores for vector winners below the lexical
cutoff. Starting synchronous SQL immediately can also delay socket dispatch.

## Decision

[HTTP search](../../design/online-embeddings.md#local-http-backfill-and-cold-search)
uses a cancellable timer on a cache miss. The existing cursor computes the
same heap and positive-score moments in the same order. For an unfiltered
query, it also retains weighted primary scores by rowid. Once the vector
screen selects IDs, SQLite looks up their rowids and adds surface and
proximity scores to a private copy. The filtered pass already has scores
for all matches.

Repeated reads with a CJK projection must also agree exactly. The reranker
checks for CJK text without advancing the shared regular expression and
accumulates matching rows in candidate order, as a full scan does.

## Alternatives considered

Rescanning for vector winners repeats the primary MATCH. Holding a read
transaction across network I/O pins a snapshot and can hide new memories.

## Consequences

Each request holds temporary scores proportional to its match count.
The sum of the monotonically increasing namespace revisions detects writes
that change shared FTS5 statistics across pooled connections. Checking it
costs a scan of the namespace heads. The [retrieval tests](../../../tests/core/retrieval/progressive-retrieval-path.test.ts)
compare the two paths and the [HTTP tests](../../../tests/integration/memory-http-service.test.ts)
check dispatch order, invalidation and cache hits.
