# NMG HTTP 云服务器初始化指南（Ubuntu 26.04 LTS / 2C2G 50GB）

这份指南对应腾讯云轻量应用服务器的一次性初始化。做完后，日常更新由 [deploy.yml](../../.github/workflows/deploy.yml) 自动完成，服务器本地不留 `deploy.sh`。

后续演进与暂缓项见 [TODO.md](TODO.md)。

目录约定：

- `/opt/nmg/app`：运行时代码与 `node_modules`（由 GitHub Actions `rsync` 同步）
- `/etc/nmg/nmg-http.json`：NMG HTTP 配置
- `/etc/nmg/nmg.env`：密钥与 DashScope Qwen Embedding 环境变量
- `/var/lib/nmg/`：SQLite 数据目录

---

## 快速开始：交给终端 AI 执行（可选）

如果使用腾讯云 OrcaTerm 等自带 AI 助手的服务器终端，可以直接把下面这段提示词贴给它完成初始化（**不要把任何真实密钥发给 AI**）：

```text
请帮我在这台 Ubuntu 26.04 LTS（2核2G）服务器上完成 Node Memory Graph (NMG) HTTP 服务的一次性初始化，严格按以下要求操作：

1. 添加 2GB Swap（/swapfile，chmod 600，写入 /etc/fstab）。
2. 安装 nginx、ufw、fail2ban、rsync、curl、ca-certificates、gnupg，并通过 NodeSource 安装 Node.js 24 LTS（确认 node -v >= v24）。
3. 配置防火墙：先 ufw default deny incoming、ufw default allow outgoing，务必先 ufw allow 当前实际 SSH 端口（默认 22/tcp）和 80/tcp，确认后再 ufw enable；同时 systemctl enable --now fail2ban。
4. 创建专用用户 nmg（useradd -m -s /bin/bash nmg）与目录 /opt/nmg/app、/etc/nmg、/var/lib/nmg（chown -R nmg:nmg /opt/nmg /var/lib/nmg）。
5. 写入 /etc/sudoers.d/nmg-deploy（chmod 440），仅允许 nmg 免密执行：
   /usr/bin/systemctl restart nmg, /usr/bin/systemctl status nmg, /usr/bin/journalctl -u nmg *
   并用 visudo -cf /etc/sudoers.d/nmg-deploy 校验。
6. 创建 /etc/nmg/nmg-http.json（监听 127.0.0.1:8787、databasePath 为 /var/lib/nmg/memory.sqlite、启用 tenantKeysEnv: NMG_TENANT_KEYS、adminKeyEnv: NMG_ADMIN_KEY，以及 imageS3 腾讯云 COS virtual-hosted 占位配置）和 /etc/nmg/nmg.env 占位模板（含 NMG_TENANT_KEYS、NMG_ADMIN_KEY、DashScope NMG_EMBED_* 且 NMG_EMBED_BATCH_SIZE=10、AWS_ACCESS_KEY_ID、AWS_SECRET_ACCESS_KEY）。执行 chown root:nmg 和 chmod 640。不要向我索要真实密钥，也不要把真实密钥打印到对话里，留给我自己用 sudo nano 填写。
7. 创建 /etc/systemd/system/nmg.service（User=nmg、EnvironmentFile=/etc/nmg/nmg.env、ExecStart=/usr/bin/node /opt/nmg/app/bin/nmg.mjs http --config /etc/nmg/nmg-http.json、Restart=on-failure、NoNewPrivileges=true、PrivateTmp=true、ProtectSystem=strict、ReadWritePaths=/var/lib/nmg），执行 daemon-reload 和 enable nmg（先不要 start，等 GitHub Actions 同步代码）。
8. 创建 /etc/nginx/sites-available/nmg 反向代理 80 端口到 127.0.0.1:8787：server_tokens off、client_max_body_size 50m；显式 location ^~ /admin { return 404; }；仅精确放行 /、/api-panel.js、/panel.css、/health、/add、/search；其余 location / { return 444; }。启用站点、移除 default，执行 nginx -t && systemctl reload nginx。
9. 为 nmg 用户生成 ed25519 部署密钥 /home/nmg/.ssh/id_deploy 并把公钥追加进 /home/nmg/.ssh/authorized_keys（chmod 600）。不要把私钥内容输出到你的回复里，只告诉我查看命令。

完成后输出以下检查结果并提醒我手动填密钥、放行腾讯云控制台防火墙 22/80 端口以及配置 GitHub Secrets：
- free -h
- node -v
- sudo ufw status verbose
- sudo nginx -t
- sudo visudo -cf /etc/sudoers.d/nmg-deploy
- sudo systemctl is-enabled nmg fail2ban nginx
```

---

## 1. 添加 2GB Swap（防 `npm ci` 触发 OOM）

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
```

## 2. 安装 Node.js 24、Nginx、`ufw`、`fail2ban`、`rsync`、`curl`

```bash
sudo apt update
sudo apt install -y nginx ufw fail2ban rsync curl ca-certificates gnupg

# 安装 Node.js 24 LTS（NodeSource）
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # 确认 >= v24
```

## 3. 配置防火墙（`ufw` + `fail2ban` + 腾讯云控制台）

> **注意**：务必先放行 SSH 端口再执行 `ufw enable`，否则会被踢出服务器。

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp      # 如果改过 SSH 端口，这里改成实际端口
sudo ufw allow 80/tcp
sudo ufw enable
sudo ufw status verbose

sudo systemctl enable --now fail2ban
sudo fail2ban-client status sshd
```

同时在**腾讯云轻量服务器控制台 → 防火墙**中，只放行 TCP `22`（或你的 SSH 端口）与 TCP `80`。

## 4. 创建 `nmg` 用户、目录与最小 `sudoers` 权限

```bash
sudo useradd -m -s /bin/bash nmg
sudo mkdir -p /opt/nmg/app /etc/nmg /var/lib/nmg
sudo chown -R nmg:nmg /opt/nmg /var/lib/nmg

sudo tee /etc/sudoers.d/nmg-deploy >/dev/null <<'EOF'
nmg ALL=(root) NOPASSWD: /usr/bin/systemctl restart nmg, /usr/bin/systemctl status nmg, /usr/bin/journalctl -u nmg *
EOF
sudo chmod 440 /etc/sudoers.d/nmg-deploy
sudo visudo -cf /etc/sudoers.d/nmg-deploy
```

## 5. 写入配置与环境变量

将本目录下的 [nmg-http.json](nmg-http.json) 放到 `/etc/nmg/nmg-http.json`，参考 [nmg.env.example](nmg.env.example) 创建 `/etc/nmg/nmg.env`：

```bash
# 生成两把不同的随机密钥
openssl rand -hex 32
openssl rand -hex 32

sudo nano /etc/nmg/nmg-http.json
sudo nano /etc/nmg/nmg.env
sudo chown root:nmg /etc/nmg/nmg-http.json /etc/nmg/nmg.env
sudo chmod 640 /etc/nmg/nmg-http.json /etc/nmg/nmg.env
```

`/etc/nmg/nmg-http.json` 默认启用多租户 `tenantKeysEnv` 与腾讯云 COS `imageS3`（`virtual-hosted`），记得把桶名和地域改成你的实际值。

公网出口受限时，可在 `/etc/nmg/nmg.env` 中按需启用[HTTP 过载保护](../README.zh-CN.md#http-过载保护)。示例默认注释。根据实际响应大小和出口余量调整，执行 `sudo systemctl restart nmg` 后生效。

`/etc/nmg/nmg.env` 配置示例：

```env
# 多租户 API Key 映射：同一租户可挂多把 Key 方便轮换且不丢数据，不同租户下同名 user_id 完全隔离
NMG_TENANT_KEYS={"bench-a":["生成的随机Key1","生成的随机Key2"]}
NMG_ADMIN_KEY=另一把不同的随机AdminKey

# 阿里云百炼 DashScope（Qwen）
NMG_EMBED_PROVIDER=openai
NMG_EMBED_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
NMG_EMBED_API_KEY=sk-你的百炼密钥
NMG_EMBED_MODEL=text-embedding-v4
NMG_EMBED_PROFILE=plain
NMG_EMBED_BATCH_SIZE=10

# 腾讯云 COS 对象存储凭证（SecretId / SecretKey）
AWS_ACCESS_KEY_ID=你的SecretId
AWS_SECRET_ACCESS_KEY=你的SecretKey
```

> - `text-embedding-v4` 单次请求最多 10 条输入，必须设置 `NMG_EMBED_BATCH_SIZE=10`。
> - 底层命名空间为 `http:<sha256(tenant_id + "\0" + user_id)>`：丢了 Key 时往对应租户数组里追加新 Key、删掉旧 Key 后 `sudo systemctl restart nmg` 即可，原数据完全保留。
> - 多租户模式下，图片对象存储路径为 `nmg/images/<tenantId>/<sha256(namespace)>/<imageHash>`（本地磁盘模式下为 `<databasePath>.images/<tenantId>/<sha256(namespace)>/<imageHash>`），方便按租户统计用量与清理。
> - `imageS3.addressingStyle`：腾讯云 COS / 阿里云 OSS / 新版 AWS S3 使用 `"virtual-hosted"`；MinIO / Cloudflare R2 使用 `"path"`。

## 6. 安装 `systemd` 服务与 Nginx 反向代理

将 [nmg.service](nmg.service) 放到 `/etc/systemd/system/nmg.service`，[nginx-nmg.conf](nginx-nmg.conf) 放到 `/etc/nginx/sites-available/nmg`：

```bash
sudo nano /etc/systemd/system/nmg.service
sudo systemctl daemon-reload
sudo systemctl enable nmg

sudo nano /etc/nginx/sites-available/nmg
sudo ln -sf /etc/nginx/sites-available/nmg /etc/nginx/sites-enabled/nmg
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
```

> 此时 `/opt/nmg/app` 还是空的，先完成第 7 步再由 GitHub Actions 触发第一次部署启动。

## 7. 配置 GitHub Actions 部署密钥（Secrets）

在服务器上为 `nmg` 用户生成专用部署密钥对：

```bash
sudo -u nmg ssh-keygen -t ed25519 -N "" -C "github-actions-nmg" -f /home/nmg/.ssh/id_deploy
sudo -u nmg bash -c 'cat /home/nmg/.ssh/id_deploy.pub >> /home/nmg/.ssh/authorized_keys && chmod 600 /home/nmg/.ssh/authorized_keys'
sudo cat /home/nmg/.ssh/id_deploy   # 复制完整私钥到 GitHub Secrets
```

打开 GitHub 仓库 → **Settings → Secrets and variables → Actions → New repository secret**，添加：

| Secret 名称 | 值 |
| --- | --- |
| `DEPLOY_HOST` | 服务器公网 IP |
| `DEPLOY_USER` | `nmg` |
| `DEPLOY_PORT` | `22`（如果改过 SSH 端口则填实际端口） |
| `DEPLOY_SSH_KEY` | 上面打印的 `id_deploy` 私钥全文 |

## 8. 首次部署与验证

1. 将本次改动推送到 `main`，或在 GitHub 仓库 **Actions → Deploy NMG HTTP → Run workflow** 手动点击运行。
2. 验证公网接口（把 `<服务器IP>` 和 `<租户Key>` 换成真实值）：

```bash
# 健康检查
curl http://<服务器IP>/health

# /admin 应返回 404（已被 Nginx 拦截）
curl -i http://<服务器IP>/admin

# 写入与检索
curl -X POST http://<服务器IP>/add \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <租户Key>' \
  -d '{"user_id":"smoke","session_id":"s1","request_id":"r1","messages":[{"role":"user","content":"我喜欢早上开会"}]}'

curl -X POST http://<服务器IP>/search \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <租户Key>' \
  -d '{"user_id":"smoke","query":"什么时候开会比较合适？","top_k":5}'
```

3. 需要查看 `/admin` 诊断页时，在**自己电脑**开 SSH 隧道加密访问：

```bash
ssh -L 8787:127.0.0.1:8787 nmg@<服务器IP>
```

然后浏览器打开 `http://127.0.0.1:8787/admin`，输入 `NMG_ADMIN_KEY`。

## 常用运维命令

```bash
sudo systemctl status nmg          # 服务状态
sudo systemctl restart nmg         # 改完 /etc/nmg/nmg.env 后重启生效
sudo journalctl -u nmg -f          # 实时日志
sudo fail2ban-client status sshd   # 查看被封 IP
```

## 在线导出 SQLite

无需停机、也无需额外安装 `sqlite3` CLI，直接用 Node.js 24 内置的 `node:sqlite` 做一致性热备并拉回本地：

```bash
ssh nmg@<服务器IP> 'node -e "const {DatabaseSync,backup}=require(\"node:sqlite\");const db=new DatabaseSync(\"/var/lib/nmg/memory.sqlite\",{readOnly:true});backup(db,\"/tmp/nmg-export.sqlite\").then(()=>db.close())"' \
  && scp nmg@<服务器IP>:/tmp/nmg-export.sqlite ./nmg-export.sqlite \
  && ssh nmg@<服务器IP> 'rm -f /tmp/nmg-export.sqlite'
```
