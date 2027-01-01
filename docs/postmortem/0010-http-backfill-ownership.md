# Cold HTTP search lost access to pending work

[中文](0010-http-backfill-ownership.zh-CN.md) · [Terms](0010-http-backfill-ownership.terms.yaml)

**Status:** resolved

## Executive summary

The HTTP service could stop a nonempty queue on a timeout. Cold searches
also returned lexical results while usable documents waited beyond the
background reservation. Tests exercised separate paths without forcing the
background owner to claim the first page before the query.

## Summary

With shared provider capacity, a queued request could expire locally.
The drain logged `23` and returned. A foreground query saw only occupied
IDs in its short candidate window and waited for the whole page.

## Impact

Committed memories remained available to lexical search. Hybrid retrieval
and credit release could stall until another operation scheduled a drain.

## Timeline

The foreground seed test started with a cold, unclaimed index. The
[load driver](../../evals/concurrency/http-pipeline-chaos.ts) also exercised
asynchronous writes followed by immediate search. Holding a page open and
injecting transport failures separately reproduced the two paths.

## Root cause

The batch result used the same value for idle and failed work. The request
timer included local admission. The foreground selector filtered after
limiting the prefix, and the service-local batch promise could not observe
another namespace's combined request.

## Guardrails added

[Transport tests](../../tests/core/embedding/embedding-provider.test.ts)
hold a permit beyond the next request's timeout. [Service tests](../../tests/integration/memory-http-service.test.ts)
check retries, input isolation and credits. [Route tests](../../tests/cli/local-memory-http.test.ts)
and [cross-namespace tests](../../tests/core/embedding-piggyback-batcher.test.ts)
control which worker claims first.

## Lessons

Inspect retrieval mode and remaining database rows together. A successful
HTTP response can conceal a missing vector, and an idle worker can still
have work in storage.
