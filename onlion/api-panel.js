/* global document, location, window */
"use strict";
const $ = (id) => document.getElementById(id);
const pretty = (value) => JSON.stringify(value, null, 2);
const drafts = new Map();
const tabs = document.querySelectorAll("[data-path]");
const help = {
  "/search": "按 user_id 检索记忆；单跳默认返回纯净正文（无 ref）。",
  "/add": "会写入真实数据；写入成功后可点击「撤销本次写入」清理。",
  "/delete": "按 request_id、memory_ids 或 all: true 物理删除指定 user_id 的记忆。",
  "/health": "检查服务进程是否可用，无需密钥。",
};

let path;
let lastJson = "";
let lastRendered = "";
let lastAddedRef = null;
const key = $("key");
const editor = $("payload");

$("base").textContent = location.origin;
if (
  location.protocol === "http:" &&
  !["127.0.0.1", "localhost", "::1", "[::1]"].includes(location.hostname)
) {
  $("http-warn").hidden = false;
}

function example() {
  if (path === "/health") return "";
  if (path === "/search") {
    return pretty({ user_id: "demo", query: "我喜欢什么时候开会？", top_k: 5 });
  }
  if (path === "/delete") {
    return pretty({ user_id: "demo", request_id: "replace-with-request-id" });
  }
  return pretty({
    user_id: "demo",
    session_id: "meetings",
    request_id: "demo-" + Date.now(),
    messages: [{ role: "user", content: "我喜欢在上午开会。" }],
  });
}

function setResponseMode(mode) {
  const showRendered = mode === "rendered" && Boolean(lastRendered);
  $("mode-json").setAttribute("aria-pressed", String(!showRendered));
  $("mode-rendered").setAttribute("aria-pressed", String(showRendered));
  $("result").textContent = showRendered ? lastRendered : lastJson;
}

function clearResponse() {
  lastJson = lastRendered = "";
  lastAddedRef = null;
  $("view-switch").hidden = true;
  $("undo-add").hidden = true;
  $("empty").hidden = false;
  $("result").hidden = true;
  $("meta").hidden = true;
  $("meta").textContent = "";
  $("meta").className = "pill";
  $("copy").disabled = true;
  $("result").textContent = "";
  $("notice").textContent = "";
}

function select(next) {
  if (path) drafts.set(path, editor.value);
  path = next;
  for (const button of tabs) {
    button.setAttribute("aria-pressed", String(button.dataset.path === path));
  }
  const method = path === "/health" ? "GET" : "POST";
  const badge = $("method");
  badge.textContent = method;
  badge.className =
    "method-badge" + (path === "/health" ? " is-get" : path === "/delete" ? " is-delete" : "");
  $("path").textContent = path;
  $("help").textContent = help[path];
  editor.value = drafts.get(path) ?? example();
  editor.disabled = $("format").disabled = $("reset").disabled = path === "/health";
  editor.placeholder = editor.disabled ? "GET 请求没有正文" : "";
  clearResponse();
}

function body() {
  if (path === "/health") return;
  const input = JSON.parse(editor.value);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("请求正文必须是 JSON 对象");
  }
  return pretty(input);
}

function authHeaders(withJson) {
  const headers = {};
  if (withJson) headers["Content-Type"] = "application/json";
  if (key.value.trim()) headers.Authorization = "Bearer " + key.value.trim();
  return headers;
}

function latencyTone(ms, ok) {
  if (!ok) return "bad";
  if (ms < 300) return "ok";
  if (ms <= 1000) return "warn";
  return "bad";
}

async function check() {
  const button = $("health");
  button.disabled = true;
  try {
    const response = await fetch("/health", {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok || (await response.json()).status !== "ok") throw new Error();
    button.className = "status ok";
    button.querySelector("span").textContent = "在线";
  } catch {
    button.className = "status bad";
    button.querySelector("span").textContent = "离线";
  } finally {
    button.disabled = false;
  }
}

async function verifyAuth() {
  const btn = $("check-auth");
  const pill = $("auth-state");
  btn.disabled = true;
  pill.hidden = false;
  pill.className = "pill";
  pill.textContent = "验证中…";
  try {
    const response = await fetch("/auth/check", {
      headers: authHeaders(false),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 404) {
      pill.className = "pill warn";
      pill.textContent = "服务端未开启 /auth/check";
      return;
    }
    if (!response.ok) {
      pill.className = "pill bad";
      pill.textContent = response.status === 401 ? "✗ 密钥无效 (401)" : "✗ HTTP " + response.status;
      return;
    }
    const info = await response.json();
    pill.className = "pill ok";
    const who = info.tenant_id ? "租户 " + info.tenant_id : info.auth_mode || "已通过";
    pill.textContent = "✓ " + who;
  } catch (error) {
    pill.className = "pill bad";
    pill.textContent = "✗ " + error.message;
  } finally {
    btn.disabled = false;
  }
}

async function run() {
  if ($("run").disabled) return;
  const controls = [$("run"), ...tabs];
  controls.forEach((b) => (b.disabled = true));
  clearResponse();
  $("empty").hidden = true;
  $("result").hidden = false;
  $("result").textContent = "请求中…";
  try {
    const data = body();
    const submitted = data ? JSON.parse(data) : null;
    const start = performance.now();
    const response = await fetch(path, {
      method: $("method").textContent,
      headers: authHeaders(Boolean(data)),
      body: data,
      redirect: "error",
      signal: AbortSignal.timeout(60000),
    });
    const elapsed = performance.now() - start;
    const raw = await response.text();
    $("meta").hidden = false;
    $("meta").className = "pill " + latencyTone(elapsed, response.ok);
    $("meta").textContent = response.status + " · " + elapsed.toFixed(1) + " ms";
    try {
      const parsed = JSON.parse(raw);
      lastJson = pretty(parsed);
      $("result").textContent = lastJson;
      if (parsed && typeof parsed.rendered === "string" && parsed.rendered.length > 0) {
        lastRendered = parsed.rendered;
        $("view-switch").hidden = false;
        setResponseMode("json");
      }
      if (
        path === "/add" &&
        response.ok &&
        submitted &&
        typeof submitted.user_id === "string" &&
        typeof submitted.request_id === "string"
      ) {
        lastAddedRef = { user_id: submitted.user_id, request_id: submitted.request_id };
        $("undo-add").hidden = false;
      }
    } catch {
      lastJson = raw || "(空响应)";
      $("result").textContent = lastJson;
      $("notice").textContent = "响应不是合法 JSON（可能来自反向代理或网关错误）。";
    }
    $("copy").disabled = false;
    if (response.status === 401) $("notice").textContent = "请检查 API 密钥。";
  } catch (error) {
    $("result").textContent = error.message;
  } finally {
    controls.forEach((b) => (b.disabled = false));
  }
}

async function undoLastAdd() {
  if (!lastAddedRef) return;
  const btn = $("undo-add");
  btn.disabled = true;
  try {
    const start = performance.now();
    const response = await fetch("/delete", {
      method: "POST",
      headers: authHeaders(true),
      body: JSON.stringify(lastAddedRef),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    const elapsed = performance.now() - start;
    const text = await response.text();
    $("meta").hidden = false;
    $("meta").className = "pill " + latencyTone(elapsed, response.ok);
    $("meta").textContent = "DELETE " + response.status + " · " + elapsed.toFixed(1) + " ms";
    if (response.ok) {
      let deletedCount = "";
      try {
        const parsed = JSON.parse(text);
        deletedCount = "（已删除 " + parsed.deleted + " 条）";
        lastJson = pretty(parsed);
        $("result").textContent = lastJson;
      } catch {
        $("result").textContent = text;
      }
      $("notice").textContent = "已撤销 request_id=" + lastAddedRef.request_id + deletedCount;
      lastAddedRef = null;
      btn.hidden = true;
    } else {
      $("notice").textContent =
        response.status === 404
          ? "服务端尚未开启 /delete 路由。"
          : "撤销失败：HTTP " + response.status;
    }
  } catch (error) {
    $("notice").textContent = "撤销失败：" + error.message;
  } finally {
    btn.disabled = false;
  }
}

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    $("notice").textContent = "已复制到剪贴板";
  } catch {
    window.prompt("请手动复制", text);
  }
}

$("curl").onclick = () => {
  try {
    const data = body();
    let command = "curl " + quote(location.origin + path);
    if (data) {
      if (key.value.trim()) command += ' -H "Authorization: Bearer ${NMG_API_KEY}"';
      command += " -H 'Content-Type: application/json' --data-raw " + quote(data);
    }
    void copy(command);
  } catch (error) {
    $("notice").textContent = error.message;
  }
};
$("mode-json").onclick = () => setResponseMode("json");
$("mode-rendered").onclick = () => setResponseMode("rendered");
$("undo-add").onclick = () => void undoLastAdd();
$("check-auth").onclick = () => void verifyAuth();
$("copy").onclick = () => void copy($("result").textContent);
$("reset").onclick = () => {
  editor.value = example();
  $("notice").textContent = "";
};
$("format").onclick = () => {
  try {
    editor.value = body();
    $("notice").textContent = "";
  } catch (error) {
    $("notice").textContent = error.message;
  }
};
$("health").onclick = () => void check();
$("run").onclick = () => void run();
key.oninput = () => {
  $("auth-state").hidden = true;
};
editor.onkeydown = (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    void run();
  }
};
for (const tab of tabs) tab.onclick = () => select(tab.dataset.path);
select("/search");
void check();
