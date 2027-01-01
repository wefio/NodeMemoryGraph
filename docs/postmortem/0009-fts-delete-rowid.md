# Two messages in one write can break HTTP deletion

[中文](0009-fts-delete-rowid.zh-CN.md) · [Terms](0009-fts-delete-rowid.terms.yaml)

**Status:** open

## Executive summary

On Node 26.13.0, deleting a two-message import returned HTTP 500. FTS5 produced an internal row ID outside the safe integer range. Node tried to return that ID even though the caller ignored the delete result. Existing route tests split messages across writes, missing this index layout.

## Summary

With a fresh HTTP database, send one `/add` containing two different texts and delete its `request_id`. The [reproducer](../experiments/runtime/http-pipeline-chaos-2026-12-31.md) captures the underlying exception without changing the HTTP error body.

## Impact

The transaction rolls back. A caller cannot assume the affected data was erased. The probe uses synthetic records only. The affected Node and SQLite version range is unknown.

## Timeline

A concurrent deletion failed after warm searches. Serial deletion by memory ID also failed. Removing the searches, other tenants and all concurrent clients left a two-request case. A separate in-memory FTS5 experiment reproduced the same value.

## Root cause

[deleteMemoryTextIndex](../../src/backends/sqlite/sqlite-text-index.ts) deletes by a small mapped row ID. In one transaction insert two rows into FTS5 with `content=''` and `contentless_delete=1`. Delete the two row IDs in order with separate statements. On the second delete, `last_insert_rowid()` yielded `9007336693694464`, verified as a BigInt. The default `StatementSync.run` conversion of `lastInsertRowid` throws `ERR_OUT_OF_RANGE`. Even an unrelated delete on the same connection can see that value.

## Guardrails added

The opt-in `fts` case in the [driver](../../evals/concurrency/http-pipeline-chaos.ts) fails on the affected server. There is no blocking regression check pending a fix.

## Lessons

Exercise multiple deletions from the same import. Check the next write on that connection as well. Changing the return mode of one statement alone leaves the connection's last row ID intact.
