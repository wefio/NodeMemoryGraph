# HTTP search on a shared 5 Mbps link

[简体中文](http-overload-2027-01-02.zh-CN.md) · [Terms](http-overload-2027-01-02.terms.yaml)

## Reproduce

After `npm ci` and `npm run build`, run `node evals/concurrency/http-pipeline-chaos.ts --scenario egress`. The [probe](../../../evals/concurrency/http-egress.ts) runs the built CLI with fresh SQLite databases and synthetic text, without an embedding provider. It checks 100 hits and an identical body length on every successful search, reconciles refusals with the admin counters and requires at least 20 successes per cell.

Each client issues another request after reading the full response, respecting `Retry-After` on 503. Each cell admits new attempts for ten seconds, then drains. A loopback proxy shares 625,000 body bytes/s across all responses in 4 KiB chunks. The enabled run uses two in-flight slots, 600,000 B/s and a 190,000-byte burst. The control leaves both limits off.

## Results

Windows, Node 26.13.0, working tree based on `ed79dba8` with this change. Each identity-encoded page was 126,288 bytes. Times are client wall time in milliseconds per attempt, with nearest-rank percentiles. Goodput counts only successful body bytes over elapsed time including drain.

| Clients | Protection | 200 | 503 | 200 P95 | 200 max | 503 P95 | Goodput (Mbps) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | off | 47 | 0 | 223 | 236 | — | 4.68 |
| 1 | on | 46 | 0 | 225 | 231 | — | 4.55 |
| 4 | off | 52 | 0 | 821 | 841 | — | 4.99 |
| 4 | on | 47 | 33 | 286 | 323 | 32 | 4.67 |
| 8 | off | 56 | 0 | 1680 | 1717 | — | 4.99 |
| 8 | on | 45 | 70 | 297 | 337 | 46 | 4.45 |

Doubling clients from four to eight added 11 ms to protected P95. The byte budget accounted for all 103 refusals. The [slow upload test](../../../tests/integration/http-overload.test.ts) isolates slot exhaustion. In calibration, a 125,000-byte burst produced fewer than 20 successes at one client. Increasing the burst above one page left room for timing variation. An earlier run at 190,000 bytes measured protected P95 of 263 and 278 ms at four and eight clients.

These short runs use one page size. Backoff reduces offered load. Times exclude retry waits and the proxy does not model packet loss, TCP retransmission, TLS or public Internet latency. The probe does not reproduce the reported 14.7-second incident or establish a production latency bound.
