/* global document */
"use strict";
const $ = (id) => document.getElementById(id);
const mib = (value) => (value / 1048576).toFixed(1) + " MiB";
const ms = (value) => (value === null ? "—" : value.toFixed(1) + " ms");
let autoTimer = null;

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
  if (embed.enabled && embed.effectiveChunkChars !== undefined && embed.effectiveChunkChars !== null) {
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

function renderPool(pool, backpressure, sweeper) {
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
    rows.push({
      label: "热区 / 试用区",
      value: pool.protected + " / " + pool.probation,
    });
  }
  if (pool.sharedHub) {
    rows.push({
      label: "共享连接",
      value: pool.sharedHub.hubs + " 写 / " + pool.sharedHub.idleReaders + " 闲读",
    });
  }
  if (pool.idleEvictions !== undefined) {
    rows.push({ label: "空闲回收", value: pool.idleEvictions });
  }
  if (pool.pendingVectors !== undefined) {
    rows.push({
      label: "待回填向量",
      value: pool.pendingVectors,
      tone: pool.pendingVectors > 0 ? "warn" : "ok",
    });
  }
  if (backpressure) {
    rows.push({
      label: "出口速率",
      value: backpressure.egressDocsPerSec + " doc/s",
    });
    rows.push({
      label: "许可等待 / 超时",
      value: backpressure.totalWaits + " / " + backpressure.totalTimeouts,
      tone: backpressure.totalTimeouts > 0 ? "warn" : "",
    });
  }
  if (sweeper) {
    rows.push({
      label: "巡检已补命名空间",
      value: sweeper.drainedNamespaces,
    });
  }
  metrics("pool", rows);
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
      queryCache,
      uptimeSeconds,
      integrations,
    } = await response.json();
    metrics("runtime", [
      { label: "进程 RSS", value: mib(rss) },
      { label: "JS 堆已用", value: mib(heapUsed) },
      { label: "活跃读取", value: scheduler.activeReads },
      { label: "前台任务", value: scheduler.foreground },
      { label: "后台排队", value: scheduler.queuedBackground },
      { label: "HTTP 在途", value: add.active + search.active },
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
    renderPool(pool, backpressure, sweeper);
    renderIntegrations(integrations, queryCache);
    $("state").textContent =
      "更新于 " + new Date().toLocaleTimeString() + " · 已运行 " + uptimeSeconds + "s";
    $("report").hidden = false;
    $("auto").hidden = false;
    $("refresh").textContent = "刷新诊断";
  } catch (error) {
    stopAuto();
    $("report").hidden = true;
    $("state").textContent = error.message;
  } finally {
    $("refresh").disabled = false;
  }
}

$("refresh").onclick = () => void refresh();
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
  $("report").hidden = true;
};
