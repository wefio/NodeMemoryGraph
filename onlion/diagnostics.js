/* global document, navigator, window */
"use strict";
const $ = (id) => document.getElementById(id);
const mib = (value) => (value / 1048576).toFixed(1) + " MiB";
const mibNum = (value) => (value / 1048576).toFixed(1);
const ms = (value) => (value === null ? "—" : value.toFixed(1) + " ms");

function formatUptime(totalSeconds) {
  let rem = Math.max(0, Math.floor(totalSeconds || 0));
  const days = Math.floor(rem / 86400);
  rem %= 86400;
  const hours = Math.floor(rem / 3600);
  rem %= 3600;
  const minutes = Math.floor(rem / 60);
  const seconds = rem % 60;
  if (days > 0) return days + "d " + hours + "h " + minutes + "m " + seconds + "s";
  if (hours > 0) return hours + "h " + minutes + "m " + seconds + "s";
  if (minutes > 0) return minutes + "m " + seconds + "s";
  return seconds + "s";
}
let autoTimer = null;
let lastSnapshot = null;
let copyResetTimer = null;

function stopAuto() {
  if (autoTimer !== null) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
  const btn = $("auto");
  btn.setAttribute("aria-pressed", "false");
  btn.textContent = "自动刷新：关";
}

function latencyClass(value) {
  if (value === null) return "";
  if (value < 300) return "ok";
  if (value <= 1000) return "warn";
  return "bad";
}

function setProgress(barId, used, limit) {
  const bar = $(barId);
  const max = limit || 1;
  bar.max = max;
  bar.value = Math.min(used, max);
  const ratio = used / max;
  bar.className = ratio >= 0.9 ? "is-bad" : ratio >= 0.7 ? "is-warn" : "";
}

function metrics(id, items) {
  $(id).replaceChildren(
    ...items.map((item) => {
      const tile = document.createElement("div");
      const label = document.createElement("span");
      const number = document.createElement("strong");
      tile.className = "metric";
      label.textContent = item.label;
      number.className = "value" + (item.tone ? " " + item.tone : "");
      number.textContent = String(item.value);
      tile.append(label, number);
      return tile;
    }),
  );
}

function pushQueryCacheRows(rows, queryCache) {
  if (!queryCache) return;
  const total = queryCache.hits + queryCache.misses;
  const rate = total ? ((100 * queryCache.hits) / total).toFixed(1) + "%" : "—";
  rows.push({
    label: "查询向量缓存",
    value: queryCache.size + " / " + queryCache.maxEntries,
  });
  rows.push({
    label: "查询缓存命中",
    value: rate + " (" + queryCache.hits + "/" + queryCache.misses + ")",
  });
}

function renderIntegrations(integrations, queryCache) {
  if (!integrations) return;
  const authLabels = {
    mixed: "单 Key + 多租户",
    "multi-tenant": "多租户",
    "single-key": "单 Key",
    none: "未启用",
  };
  const imageText =
    integrations.images.storage === "s3"
      ? "S3 (" + integrations.images.addressingStyle + ", " + integrations.images.region + ")"
      : "本地磁盘";
  const embed = integrations.embedding;
  const embedText = embed.enabled
    ? [embed.provider, embed.model, embed.batchSize ? "batch=" + embed.batchSize : null]
        .filter(Boolean)
        .join(" · ")
    : "未启用";
  const rows = [
    { label: "鉴权模式", value: authLabels[integrations.auth.mode] ?? integrations.auth.mode },
    {
      label: "租户 / 密钥数",
      value: integrations.auth.tenantCount + " / " + integrations.auth.tenantKeyCount,
    },
    { label: "图片存储", value: imageText },
    { label: "Embedding", value: embedText },
  ];
  if (
    embed.enabled &&
    embed.effectiveChunkChars !== undefined &&
    embed.effectiveChunkChars !== null
  ) {
    rows.push({
      label: "切片阈值",
      value: embed.effectiveChunkChars === 0 ? "关闭 (0)" : embed.effectiveChunkChars + " 字",
    });
  }
  const card = embed.modelCard;
  if (card) {
    rows.push({ label: "模型上下文", value: card.contextTokens + " tok" });
    if (card.rpmLimit || card.tpmLimit) {
      const rpm = card.rpmLimit ? card.rpmLimit : "—";
      const tpm = card.tpmLimit ? Math.round(card.tpmLimit / 1000) + "k" : "—";
      rows.push({ label: "限流 RPM / TPM", value: rpm + " / " + tpm });
    }
  }
  pushQueryCacheRows(rows, queryCache);
  metrics("integrations", rows);
}

function pushSweeperRows(rows, sweeper) {
  if (!sweeper) return;
  rows.push({
    label: "巡检状态",
    value: sweeper.paused ? "已暂停" : "运行中",
    tone: sweeper.paused ? "warn" : "ok",
  });
  rows.push({
    label: "未补命名空间",
    value: sweeper.lastPendingNamespaces + " 个 (" + (sweeper.pendingTotalDocs ?? 0) + " 条)",
    tone: sweeper.lastPendingNamespaces > 0 ? "warn" : "ok",
  });
  rows.push({ label: "巡检已补命名空间", value: sweeper.drainedNamespaces });
}

function pushBatchBackfillRows(rows, batchBackfill) {
  if (!batchBackfill) return;
  const failed = batchBackfill.state === "failed";
  const label =
    failed && batchBackfill.error
      ? "failed · " + batchBackfill.error
      : batchBackfill.state +
        " · " +
        batchBackfill.completedRequests +
        "/" +
        batchBackfill.requestCount +
        " (已导入 " +
        batchBackfill.importedDocs +
        ")";
  const tone = failed ? "bad" : batchBackfill.state === "running" ? "warn" : "";
  rows.push({ label: "半价批处理", value: label, tone });
}

function pushBackpressureRows(rows, backpressure) {
  if (!backpressure) return;
  rows.push({ label: "出口速率", value: backpressure.egressDocsPerSec + " doc/s" });
  rows.push({
    label: "许可等待 / 超时",
    value: backpressure.totalWaits + " / " + backpressure.totalTimeouts,
    tone: backpressure.totalTimeouts > 0 ? "warn" : "",
  });
}

function renderPool(pool, backpressure, sweeper, batchBackfill) {
  if (!pool) {
    $("pool-usage").textContent = "—";
    setProgress("pool-bar", 0, 1);
    $("pool").textContent = "当前后端未提供统计。";
    return;
  }
  const total = pool.hits + pool.misses;
  const hitRate = total ? ((100 * pool.hits) / total).toFixed(1) + "%" : "—";
  $("pool-usage").textContent = pool.size + " / " + pool.limit;
  setProgress("pool-bar", pool.size, pool.limit);
  const rows = [
    { label: "已用 / 上限", value: pool.size + " / " + pool.limit },
    { label: "命中率", value: hitRate },
    { label: "复用", value: pool.hits },
    { label: "新建尝试", value: pool.misses },
  ];
  if (pool.active !== undefined) rows.push({ label: "活跃槽位", value: pool.active });
  if (pool.protected !== undefined && pool.probation !== undefined) {
    rows.push({ label: "热区 / 试用区", value: pool.protected + " / " + pool.probation });
  }
  if (pool.sharedHub) {
    rows.push({
      label: "共享连接",
      value: pool.sharedHub.hubs + " 写 / " + pool.sharedHub.idleReaders + " 闲读",
    });
  }
  if (pool.idleEvictions !== undefined) rows.push({ label: "空闲回收", value: pool.idleEvictions });
  if (pool.pendingVectors !== undefined) {
    rows.push({
      label: "待回填向量",
      value: pool.pendingVectors,
      tone: pool.pendingVectors > 0 ? "warn" : "ok",
    });
  }
  if (pool.lastBackfillError) {
    rows.push({ label: "最近回填错误", value: pool.lastBackfillError, tone: "bad" });
  }
  pushBackpressureRows(rows, backpressure);
  pushSweeperRows(rows, sweeper);
  pushBatchBackfillRows(rows, batchBackfill);
  metrics("pool", rows);
}

function syncBackfillButtons(sweeper, batchBackfill) {
  const pauseBtn = $("pause-sweeper");
  const batchBtn = $("start-batch");
  if (sweeper) {
    pauseBtn.hidden = false;
    pauseBtn.textContent = sweeper.paused ? "恢复自动回填" : "暂停自动回填";
    pauseBtn.setAttribute("aria-pressed", sweeper.paused ? "true" : "false");
  } else {
    pauseBtn.hidden = true;
  }
  if (batchBackfill) {
    const busy =
      batchBackfill.state === "submitting" ||
      batchBackfill.state === "running" ||
      batchBackfill.state === "importing";
    batchBtn.hidden = false;
    batchBtn.disabled = busy;
    batchBtn.textContent = busy ? "批处理进行中…" : "半价批处理清欠账";
  } else {
    batchBtn.hidden = true;
  }
}

function hideActionButtons() {
  $("copy").hidden = true;
  $("pause-sweeper").hidden = true;
  $("start-batch").hidden = true;
}

function formatPoolLine(pool) {
  if (!pool) return "pool: none";
  const total = pool.hits + pool.misses;
  const hitRate = total ? ((100 * pool.hits) / total).toFixed(1) + "%" : "—";
  const prot = pool.protected ?? "—";
  const prob = pool.probation ?? "—";
  const hub = pool.sharedHub ? pool.sharedHub.hubs + "w/" + pool.sharedHub.idleReaders + "r" : "—";
  const lastErr = pool.lastBackfillError ?? "none";
  return (
    "pool: " +
    pool.size +
    "/" +
    pool.limit +
    " hit=" +
    hitRate +
    "(" +
    pool.hits +
    "/" +
    pool.misses +
    ") active=" +
    (pool.active ?? "—") +
    " prot/prob=" +
    prot +
    "/" +
    prob +
    " hub=" +
    hub +
    " evict=" +
    (pool.idleEvictions ?? "—") +
    " pending=" +
    (pool.pendingVectors ?? "—") +
    " lastErr=" +
    lastErr
  );
}

function formatFlowLine(backpressure, sweeper, piggyback, batchBackfill, queryCache) {
  const bp = backpressure
    ? "egress=" +
      backpressure.egressDocsPerSec +
      "doc/s wait/to=" +
      backpressure.totalWaits +
      "/" +
      backpressure.totalTimeouts +
      " soft=" +
      backpressure.softHits +
      " red=" +
      backpressure.earlyRejectedCount +
      "/" +
      backpressure.rejectedCount
    : "egress=—";
  const sw = sweeper
    ? sweeper.drainedNamespaces +
      " pendingNs=" +
      sweeper.lastPendingNamespaces +
      "(" +
      (sweeper.pendingTotalDocs ?? 0) +
      ") paused=" +
      (sweeper.paused ? 1 : 0)
    : "—";
  const bt = batchBackfill
    ? " batch=" +
      batchBackfill.state +
      "(" +
      batchBackfill.importedDocs +
      "/" +
      batchBackfill.docCount +
      ")"
    : "";
  const pg = piggyback ? piggyback.totalPiggybacked + "/" + piggyback.batchesAugmented : "—";
  let qc = "—";
  if (queryCache) {
    const total = queryCache.hits + queryCache.misses;
    const rate = total ? ((100 * queryCache.hits) / total).toFixed(1) + "%" : "—";
    qc =
      queryCache.size +
      "/" +
      queryCache.maxEntries +
      "(" +
      rate +
      " " +
      queryCache.hits +
      "/" +
      queryCache.misses +
      ")";
  }
  return "flow: " + bp + " sweep=" + sw + bt + " piggy=" + pg + " qcache=" + qc;
}

function formatPolicerAndEmbedLine(tenantPolicer, integrations) {
  const policer = tenantPolicer
    ? "allow=" + tenantPolicer.allowedCount + " rej=" + tenantPolicer.rejectedCount
    : "off";
  const embed = integrations?.embedding;
  if (!embed || !embed.enabled) return "policer: " + policer + " | embed: off";
  const card = embed.modelCard;
  const chunk =
    embed.effectiveChunkChars === undefined || embed.effectiveChunkChars === null
      ? "—"
      : embed.effectiveChunkChars;
  const ctx = card ? card.contextTokens : "—";
  const rpm = card?.rpmLimit ?? "—";
  const tpm = card?.tpmLimit ? Math.round(card.tpmLimit / 1000) + "k" : "—";
  return (
    "policer: " +
    policer +
    " | embed: " +
    embed.provider +
    "/" +
    embed.model +
    " batch=" +
    (embed.batchSize ?? "—") +
    " chunk=" +
    chunk +
    " ctx=" +
    ctx +
    " rpm=" +
    rpm +
    " tpm=" +
    tpm
  );
}

function formatSnapshot(data, capturedAt) {
  const {
    rss,
    heapUsed,
    scheduler,
    cache,
    pool,
    search,
    add,
    backpressure,
    sweeper,
    piggyback,
    batchBackfill,
    tenantPolicer,
    shed,
    queryCache,
    build,
    uptimeSeconds,
    integrations,
  } = data;
  return [
    "[NMG Admin Snapshot] " +
      capturedAt +
      " · uptime=" +
      formatUptime(uptimeSeconds) +
      (build?.commit ? " · commit=" + build.commit : ""),
    "runtime: rss=" +
      mibNum(rss) +
      "MiB heap=" +
      mibNum(heapUsed) +
      "MiB activeReads=" +
      scheduler.activeReads +
      " fg=" +
      scheduler.foreground +
      " queuedBg=" +
      scheduler.queuedBackground +
      " httpActive=" +
      (add.active + search.active),
    "search: n=" +
      search.completed +
      " err=" +
      search.errors +
      " p50=" +
      ms(search.p50) +
      " p95=" +
      ms(search.p95) +
      " | add: n=" +
      add.completed +
      " err=" +
      add.errors +
      " p50=" +
      ms(add.p50) +
      " p95=" +
      ms(add.p95),
    "cache: " +
      mibNum(cache.total) +
      "/" +
      mibNum(cache.limit) +
      "MiB (vec=" +
      mibNum(cache.vectors) +
      " cand=" +
      mibNum(cache.candidates) +
      " pack=" +
      mibNum(cache.packing) +
      " pin=" +
      mibNum(cache.pinned) +
      ")",
    formatPoolLine(pool),
    formatFlowLine(backpressure, sweeper, piggyback, batchBackfill, queryCache),
    formatPolicerAndEmbedLine(tenantPolicer, integrations),
    ...(shed ? ["shed: inflight=" + shed.inflight + " egress=" + shed.egress] : []),
  ].join("\n");
}

function resetCopyButtonSoon(label) {
  const btn = $("copy");
  btn.textContent = label;
  if (copyResetTimer !== null) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    btn.textContent = "复制诊断";
    copyResetTimer = null;
  }, 1500);
}

async function copyText(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to execCommand on non-HTTPS origins or restricted permissions.
    }
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  if (!ok) throw new Error("Copy command failed");
}

async function refresh() {
  if ($("refresh").disabled) return;
  $("refresh").disabled = true;
  $("state").textContent = "正在读取…";
  try {
    const response = await fetch("/admin/status", {
      headers: { Authorization: "Bearer " + $("key").value.trim() },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      throw new Error(
        response.status === 401
          ? "管理密钥无效，请检查后重试。"
          : "读取失败 · HTTP " + response.status,
      );
    }
    const data = await response.json();
    const {
      rss,
      heapUsed,
      scheduler,
      cache,
      pool,
      search,
      add,
      shed,
      backpressure,
      sweeper,
      batchBackfill,
      queryCache,
      build,
      uptimeSeconds,
      integrations,
    } = data;
    lastSnapshot = { data, capturedAt: new Date().toISOString() };
    metrics("runtime", [
      { label: "进程 RSS", value: mib(rss) },
      { label: "JS 堆已用", value: mib(heapUsed) },
      { label: "活跃读取", value: scheduler.activeReads },
      { label: "前台任务", value: scheduler.foreground },
      { label: "后台排队", value: scheduler.queuedBackground },
      { label: "HTTP 在途", value: add.active + search.active },
      ...(shed
        ? [
            { label: "在途超限拒绝", value: shed.inflight },
            { label: "出口超限拒绝", value: shed.egress },
          ]
        : []),
    ]);
    $("usage").textContent = mib(cache.total) + " / " + mib(cache.limit);
    setProgress("bar", cache.total, cache.limit);
    metrics("cache", [
      { label: "向量", value: mib(cache.vectors) },
      { label: "候选", value: mib(cache.candidates) },
      { label: "原生打包", value: mib(cache.packing) },
      { label: "固定中", value: mib(cache.pinned) },
    ]);
    for (const [id, r] of Object.entries({ search, add })) {
      metrics(id, [
        { label: "已完成", value: r.completed },
        { label: "错误", value: r.errors, tone: r.errors > 0 ? "bad" : "" },
        { label: "P50", value: ms(r.p50), tone: latencyClass(r.p50) },
        { label: "P95", value: ms(r.p95), tone: latencyClass(r.p95) },
      ]);
    }
    renderPool(pool, backpressure, sweeper, batchBackfill);
    renderIntegrations(integrations, queryCache);
    syncBackfillButtons(sweeper, batchBackfill);
    $("state").textContent =
      "更新于 " +
      new Date().toLocaleTimeString() +
      " · 已运行 " +
      formatUptime(uptimeSeconds) +
      (build?.commit ? " · 版本 " + build.commit : "");
    $("report").hidden = false;
    $("auto").hidden = false;
    $("copy").hidden = false;
    $("refresh").textContent = "刷新诊断";
  } catch (error) {
    stopAuto();
    lastSnapshot = null;
    hideActionButtons();
    $("report").hidden = true;
    $("state").textContent = error.message;
  } finally {
    $("refresh").disabled = false;
  }
}

async function postAdminAction(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + $("key").value.trim(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body ?? {}),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload?.error?.message || "操作失败 · HTTP " + response.status);
  }
  return payload;
}

$("refresh").onclick = () => void refresh();
$("pause-sweeper").onclick = () => {
  if (!lastSnapshot?.data?.sweeper) return;
  const targetPaused = !lastSnapshot.data.sweeper.paused;
  $("pause-sweeper").disabled = true;
  void postAdminAction("/admin/backfill/pause", { paused: targetPaused })
    .then(() => refresh())
    .catch((error) => {
      $("state").textContent = error.message;
    })
    .finally(() => {
      $("pause-sweeper").disabled = false;
    });
};
$("start-batch").onclick = () => {
  if (
    !window.confirm("将自动暂停实时巡检，并提交半价 Batch API 任务回填所有未补向量，是否继续？")
  ) {
    return;
  }
  $("start-batch").disabled = true;
  void postAdminAction("/admin/backfill/batch", {})
    .then((result) => {
      if (!result.started && result.reason === "no_pending_vectors") {
        $("state").textContent = "当前没有待回填向量。";
      }
      return refresh();
    })
    .catch((error) => {
      $("state").textContent = error.message;
      $("start-batch").disabled = false;
    });
};
$("copy").onclick = () => {
  if (!lastSnapshot) return;
  const text = formatSnapshot(lastSnapshot.data, lastSnapshot.capturedAt);
  void copyText(text)
    .then(() => resetCopyButtonSoon("已复制 ✓"))
    .catch(() => resetCopyButtonSoon("复制失败"));
};
$("auto").onclick = () => {
  if (autoTimer !== null) {
    stopAuto();
    return;
  }
  autoTimer = setInterval(() => void refresh(), 5000);
  $("auto").setAttribute("aria-pressed", "true");
  $("auto").textContent = "自动刷新：开 (5s)";
};
$("key").onkeydown = (e) => {
  if (e.key === "Enter") void refresh();
};
$("key").oninput = () => {
  stopAuto();
  lastSnapshot = null;
  hideActionButtons();
  $("report").hidden = true;
};
