/* global document, location, window */
"use strict";
const $ = (id) => document.getElementById(id);
const pretty = (value) => JSON.stringify(value, null, 2);
const drafts = new Map();
const tabs = document.querySelectorAll("[data-path]");
const help = {
  "/search": "用同一个 user_id 检索已写入的记忆。",
  "/add": "会写入真实数据。重试时保留 request_id，修改内容后请换新 ID。",
  "/health": "检查当前服务是否可用，无需密钥。",
};
let path;
let lastJson = "";
let lastRendered = "";
let showingRendered = false;
const key = $("key"),
  editor = $("payload");
$("base").textContent = location.origin;
if (
  location.protocol === "http:" &&
  !["127.0.0.1", "localhost", "::1", "[::1]"].includes(location.hostname)
) {
  $("http-warn").hidden = false;
}

function example() {
  if (path === "/health") return "";
  return pretty(
    path === "/search"
      ? { user_id: "demo", query: "我喜欢什么时候开会？", top_k: 5 }
      : {
          user_id: "demo",
          session_id: "meetings",
          request_id: "demo-" + Date.now(),
          messages: [{ role: "user", content: "我喜欢在上午开会。" }],
        },
  );
}

function select(next) {
  if (path) drafts.set(path, editor.value);
  path = next;
  for (const button of tabs)
    button.setAttribute("aria-pressed", String(button.dataset.path === path));
  $("method").textContent = path === "/health" ? "GET" : "POST";
  $("path").textContent = path;
  $("help").textContent = help[path];
  editor.value = drafts.get(path) ?? example();
  editor.disabled = $("format").disabled = $("reset").disabled = path === "/health";
  editor.placeholder = editor.disabled ? "GET 请求没有正文" : "";
  lastJson = lastRendered = "";
  showingRendered = false;
  $("view").hidden = true;
  $("empty").hidden = false;
  $("result").hidden = $("copy").disabled = true;
  $("result").textContent = $("meta").textContent = $("notice").textContent = "";
}

function body() {
  if (path === "/health") return;
  const input = JSON.parse(editor.value);
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("请求正文必须是 JSON 对象");
  return pretty(input);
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
    button.querySelector("span").textContent = "服务在线";
  } catch {
    button.className = "status bad";
    button.querySelector("span").textContent = "连接失败";
  } finally {
    button.disabled = false;
  }
}

async function run() {
  if ($("run").disabled) return;
  const controls = [$("run"), ...tabs];
  controls.forEach((b) => (b.disabled = true));
  lastJson = lastRendered = "";
  showingRendered = false;
  $("view").hidden = true;
  $("empty").hidden = $("copy").disabled = true;
  $("result").hidden = false;
  $("result").textContent = "请求中…";
  $("meta").textContent = $("notice").textContent = "";
  try {
    const data = body();
    const headers = {};
    if (data) {
      headers["Content-Type"] = "application/json";
      if (key.value.trim()) headers.Authorization = "Bearer " + key.value.trim();
    }
    const start = performance.now();
    const response = await fetch(path, {
      method: $("method").textContent,
      headers,
      body: data,
      redirect: "error",
      signal: AbortSignal.timeout(60000),
    });
    const raw = await response.text();
    $("meta").className = response.ok ? "ok" : "bad";
    $("meta").textContent =
      response.status + " · " + (performance.now() - start).toFixed(1) + " ms";
    try {
      const parsed = JSON.parse(raw);
      lastJson = pretty(parsed);
      $("result").textContent = lastJson;
      if (parsed && typeof parsed.rendered === "string" && parsed.rendered.length > 0) {
        lastRendered = parsed.rendered;
        $("view").textContent = "查看渲染文本";
        $("view").hidden = false;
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
$("view").onclick = () => {
  if (!lastRendered) return;
  showingRendered = !showingRendered;
  $("result").textContent = showingRendered ? lastRendered : lastJson;
  $("view").textContent = showingRendered ? "查看原始 JSON" : "查看渲染文本";
};
$("copy").onclick = () => copy($("result").textContent);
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
$("health").onclick = check;
$("run").onclick = run;
editor.onkeydown = (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    void run();
  }
};
for (const tab of tabs) tab.onclick = () => select(tab.dataset.path);
select("/search");
void check();
