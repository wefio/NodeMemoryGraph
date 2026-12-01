# 云端部署与 EdgeOne / COS 避坑参考

> 本笔记从已移除的旧版 `onlion` 无状态 Worker 实现与迁移记录中提炼，供后续基于 `src/integration/memory-http-service.ts`、`src/integration/memory-http-protocol.ts` 和 `src/cli/local-memory-http.ts` 重新编写云端适配时参考。

## 1. 后续云端适配的推荐起点

- **有盘 / 容器 / 云主机**：直接复用或薄封装 [`src/cli/local-memory-http.ts`](../src/cli/local-memory-http.ts)（含 `LocalBackendPool`、`/health`、`/add`、`/search`），底层已经对接 [`HttpMemoryService`](../src/integration/memory-http-service.ts)。
- **Serverless / 无状态函数**：不要沿用旧版 2,200+ 行单文件 Worker + 手写分片/append-log 的复杂度，按目标平台特性重新在 [`HttpMemoryService`](../src/integration/memory-http-service.ts) 与 [`memory-http-protocol.ts`](../src/integration/memory-http-protocol.ts) 之上写适配层即可。

## 2. EdgeOne Cloud Functions (Makers) 硬约束

1. **请求与响应体上限**：单次请求体和响应体均为 **6 MiB**（Search 大页返回需注意控制体积）。
2. **超时与包体积**：默认超时 30s，可在 `edgeone.json` 配到 **120s**；代码包（含依赖）上限 **128 MB**。
3. **环境变量限制**：单条环境变量值上限 **1000 字节**，且修改后**只对新部署生效**。
4. **函数地域**：`edgeone.json` 中的 `cloudFunctions.regions` 对已存在项目不生效；必须在控制台项目设置中指定，且下一次部署生效。建议响应头返回 `x-nmg-region`（读 `context.server.region`）验证实际落点，避免函数与对象存储跨区产生数倍延迟。
5. **路由与导出坑**：
   - catch-all 必须放在 `cloud-functions/[[default]].js`（根下），放在 `cloud-functions/api/` 下只会匹配 `/api/*`。另外 `[[default]].js` 不匹配根路径 `/`，需要同时放一份 `cloud-functions/index.js`。
   - 构建器静态扫描具名导出：必须写 `export function onRequest(context)`；`export default function onRequest` 会被 esbuild 改写成 `export { onRequest as default }` 导致全站 404。
   - 平台传入的 `request.body` 可能不是标准 WHATWG `ReadableStream`（缺少 `getReader`），读取请求体前需兼容归一化。
6. **域名与网络**：`*.edgeone.cool` 为临时预览域名；大陆直连需配置含中国大陆加速区域或绑定自定义域名（ACME 证书校验记录 `_dnsauth.*` 必须保持仅 DNS 解析）。
7. **ZIP 手传打包**：Windows 下 git-bash `tar` 或 PowerShell `Compress-Archive` 处理 `[[default]].js` 方括号会有问题，需用规范 ZIP 工具或直接目录上传。

## 3. 腾讯云 COS 适配避坑（替代 R2）

若在对象存储上模拟单文件并发 CAS，注意以下 COS 特性：

1. **没有 `If-Match` / `If-None-Match`**：COS `PUT Object` 只支持 `x-cos-forbid-overwrite: true`（对象已存在时返回 `409 FileAlreadyExists`）。
2. **桶绝对不能开启版本控制**：COS 官方明确版本控制开启时 `x-cos-forbid-overwrite` 会失效，导致首次创建屏障和并发 CAS 全部失效。上线前需用 `HEAD bucket?versioning` 核验，且桶须与函数**同地域**。
3. **ETag 归一化**：COS 返回带双引号的 `ETag`，比较前需剥离首尾引号并统一大小写。
4. **基于 Claim 对象的 CAS 模拟**：
   - 目标 `key` 期望 ETag 为 `E` 时，先对 `claims/<sha1(key + '\0' + E)>.json` 执行 `PUT` + `x-cos-forbid-overwrite: true` 抢占独占权（409 说明并发冲突，返回 falsy 让上层重试）。
   - `HEAD key` 确认当前 ETag 仍等于 `E`（不等则删除 claim 并返回 falsy）。
   - 无条件 `PUT key` 写入新状态，随后尽力 `DELETE` claim。
   - 若写入中途超时导致 claim 残留，可依据 claim 对象的 `Last-Modified` 超过阈值（如 >10s）后清理接管。
5. **最小 5 类存储原语 & CAM 权限**：
   - 存储适配只需实现 `get`、`head`、`put`（支持条件写）、`delete`（批量 `POST /?delete` 每次上限 1000 个键）、`list`（`GET /?list-type=2`）。
   - 子账号最小 CAM 权限为 `cos:PutObject`、`cos:GetObject`、`cos:HeadObject`、`cos:DeleteObject`、`cos:GetBucket`（注意列举权限叫 `GetBucket` 而非 `ListObjects`）。
6. **COS 签名 V5**：使用 HMAC-SHA1 自签名即可零依赖对接，单次请求需设短超时（如 20s）避免卡死直到平台 120s 强杀。

## 4. 无状态运行时的 SQLite WASM 与 Embedding 注意事项

- **WASM 内联**：Node 20 等无状态函数环境通常不支持直接 `import ... from './sqlite3.wasm'`，打包时需将 `.wasm` 内联为 base64（`new WebAssembly.Module(Buffer.from(..., 'base64'))`）。
- **Embedding 限流与分批**：如 DashScope `text-embedding-v4` 单次请求最多 10 条输入（需通过 `NMG_EMBED_BATCH_SIZE` 控制），且跨境/跨区偶发 socket 重置需配合重试机制。
