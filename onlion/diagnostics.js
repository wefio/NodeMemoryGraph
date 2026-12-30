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
function metrics(id, items) {
  $(id).replaceChildren(
    ...Object.entries(items).map(([name, value]) => {
      const tile = document.createElement("div"),
        number = document.createElement("strong");
      tile.className = "metric";
      number.className = "value";
      number.textContent = value;
      tile.append(name, number);
      return tile;
    }),
  );
}
async function refresh() {
  if ($("refresh").disabled) return;
  $("refresh").disabled = true;
  $("report").hidden = true;
  $("state").textContent = "正在读取…";
  try {
    const response = await fetch("/admin/status", {
      headers: { Authorization: "Bearer " + $("key").value.trim() },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok)
      throw new Error(
        response.status === 401
          ? "管理密钥无效，请检查后重试。"
          : "读取失败 · HTTP " + response.status,
      );
    const { rss, heapUsed, scheduler, cache, pool, search, add, uptimeSeconds, integrations } =
      await response.json();
    metrics("runtime", {
      "进程 RSS": mib(rss),
      "JS 堆已用": mib(heapUsed),
      活跃读取: scheduler.activeReads,
      前台任务: scheduler.foreground,
      后台排队: scheduler.queuedBackground,
      "HTTP 在途": add.active + search.active,
    });
    $("usage").textContent = mib(cache.total) + " / " + mib(cache.limit);
    $("bar").max = cache.limit || 1;
    $("bar").value = cache.total;
    metrics("cache", {
      向量: mib(cache.vectors),
      候选: mib(cache.candidates),
      原生打包: mib(cache.packing),
      固定中: mib(cache.pinned),
    });
    for (const [id, r] of Object.entries({ search, add })) {
      metrics(id, { 已完成: r.completed, 错误: r.errors, P50: ms(r.p50), P95: ms(r.p95) });
    }
    if (pool) {
      const total = pool.hits + pool.misses;
      metrics("pool", {
        "已用 / 上限": pool.size + " / " + pool.limit,
        复用: pool.hits,
        新建尝试: pool.misses,
        命中率: total ? ((100 * pool.hits) / total).toFixed(1) + "%" : "—",
      });
    } else $("pool").textContent = "当前后端未提供统计。";
    if (integrations) {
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
      const embedText = integrations.embedding.enabled
        ? [
            integrations.embedding.provider,
            integrations.embedding.model,
            integrations.embedding.batchSize ? "batch=" + integrations.embedding.batchSize : null,
          ]
            .filter(Boolean)
            .join(" · ")
        : "未启用";
      metrics("integrations", {
        鉴权模式: authLabels[integrations.auth.mode] ?? integrations.auth.mode,
        "租户 / 密钥数":
          integrations.auth.tenantCount + " / " + integrations.auth.tenantKeyCount,
        图片存储: imageText,
        Embedding: embedText,
      });
    }
    $("state").textContent =
      "更新于 " + new Date().toLocaleTimeString() + " · 已运行 " + uptimeSeconds + " 秒";
    $("report").hidden = false;
    $("auto").hidden = false;
    $("refresh").textContent = "刷新诊断";
  } catch (error) {
    stopAuto();
    $("state").textContent = error.message;
  } finally {
    $("refresh").disabled = false;
  }
}
$("refresh").onclick = refresh;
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
