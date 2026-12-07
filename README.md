# MediaForge

基于 FastAPI 的 AI 创作工作台，集成 AI 图片生成、编辑、视频生成和对话能力。

## 环境要求

| 组件 | 最低版本 | 说明 |
|------|---------|------|
| Python | 3.11 | 版本由 `.python-version` 锁定 |
| uv | 最新版 | Python 依赖管理 |
| Node.js / npm | Node.js 18+ | 前端模块构建 |
| PostgreSQL | 14+ | 用户、会话和元数据存储 |
| Redis | 6.2+ | 会话缓存、画布任务队列和崩溃消息接管 |
| MinIO | 最新稳定版 | 图片、视频和素材存储 |
| FFmpeg | 5.0+ | 视频封面、抽帧和视频理解 |

外部依赖的安装说明见：

- [PostgreSQL 安装流程](docs/PostgreSQL安装流程.md)
- [Redis 安装流程](docs/Redis安装流程.md)
- [MinIO 安装流程](docs/MinIO安装流程.md)
- [FFmpeg 安装流程](docs/FFmpeg安装流程.md)

## 环境搭建

### 开发环境配置

日常开发、测试、故障排查和部署交接见[开发指南](docs/开发指南.md)。

完整的安装、配置、启动、日常开发和备份恢复步骤见
[开发环境完整部署流程](docs/开发环境完整部署流程.md)。

开发和生产均使用 Docker Compose，开发配置复用生产的 API、Worker、PostgreSQL、Redis、MinIO 服务定义。
需要 Ubuntu 原生 Docker Engine 和 Docker Compose **2.24.4 或更新版本**。
按 [Docker 官方 Ubuntu 安装流程](https://docs.docker.com/engine/install/ubuntu/)
安装 Engine、CLI、Buildx 和 Compose 插件，然后执行 `sudo systemctl enable --now docker`。
WSL 中需启用 systemd，并关闭 Docker Desktop 对当前 Ubuntu 的集成，避免覆盖原生 CLI 和 socket。
使用 `docker info` 确认服务端为当前 Ubuntu，数据目录为 `/var/lib/docker`。

在项目根目录执行：

```bash
cp config/dev/.env.example config/dev/.env
# 将以下命令生成的值填入 config/dev/.env 的 APP_SECRET_KEY
openssl rand -hex 32
docker compose -f config/dev/compose.yml up -d --build
```

也可用 `./scripts/dev.sh up` 启动，`down` 停止，`logs` 查看日志，
`frontend` 重新构建前端，`worker` 重启任务进程，`test` 运行后端测试。

访问 http://localhost:3000（端口可通过 `DEV_HTTP_PORT` 修改）；MinIO API / 控制台分别位于本机 19000 / 19001 端口。
首次启动会构建应用和 MinIO 镜像，并在 Node 容器中安装依赖、构建前端。
无需在宿主机安装 Python、Node、PostgreSQL、Redis 或 MinIO。
PostgreSQL 和 Redis 的本机调试端口分别为 15432、16379，仅绑定回环地址。
开发数据存放在 `mediaforge-dev` 项目的独立 Docker 卷中，停止容器后仍会保留。
已有 `config/dev/.env` 请先备份并补齐模板中的基础设施变量；不要覆盖现有密钥。
原生服务中的数据库、对象存储数据不会自动迁移，应通过备份恢复迁移，并保留原 APP_SECRET_KEY。

```bash
# 查看服务状态和日志
docker compose -f config/dev/compose.yml ps
docker compose -f config/dev/compose.yml logs -f api worker
# 后端源码挂载到容器，API 自动重载；Worker 改动后需重启
docker compose -f config/dev/compose.yml restart worker
# 修改前端后重新构建，然后刷新浏览器
docker compose -f config/dev/compose.yml run --rm frontend
# 修改 Python 依赖后重新构建
docker compose -f config/dev/compose.yml up -d --build api worker
# 在容器中运行后端测试
docker compose -f config/dev/compose.yml exec api python -m pytest
# 停止（保留数据；不要添加 -v，除非要清空开发数据）
docker compose -f config/dev/compose.yml down
```

应用与基础设施的连接地址由 Compose 注入，`config/.env` 中同名旧配置不会覆盖这些地址。
应用容器使用 UID 10001；自定义挂载目录需要允许该用户访问。
生产部署继续使用 `config/deploy/`，详见
[生产环境完整部署方案](docs/生产环境完整部署方案.md)。
下文宿主机安装步骤仅用于需要直接运行工具的排障场景。

### 安装 uv

```bash
# macOS / Linux
curl -LsSf https://astral.sh/uv/install.sh | sh

# Windows
powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
```

安装完成后，确认 `uv --version` 可用。

### 安装 Python 依赖

在项目根目录执行：

```bash
uv sync
```

该命令会创建 `.venv`，并根据 `pyproject.toml` 安装后端依赖。

### 安装前端依赖

首次构建前端，或 `package-lock.json` 发生变化后，在 `frontend/` 目录执行：

```bash
npm ci
```

`npm ci` 会删除现有 `node_modules`，严格按照 `package-lock.json` 安装固定版本，适合 CI/CD 和生产构建。它不会自动构建前端。

### 配置基础设施

确保 PostgreSQL 已创建数据库和用户：

```sql
CREATE USER mediaforge WITH PASSWORD 'readygo123';
CREATE DATABASE mediaforge OWNER mediaforge;
```

确保 Redis、MinIO 已启动。服务启动时会自动创建以下 bucket：

- `mediaforge-private`
- `mediaforge-public`
- `mediaforge-temp`

确认 FFmpeg 已安装并在 PATH 中：

```bash
ffmpeg -version
```

### 配置环境变量

基础设施配置可以通过 Shell export 或 systemd 注入：

```bash
export DATABASE_URL=postgresql://mediaforge:readygo123@127.0.0.1:5432/mediaforge
export MINIO_ENDPOINT=127.0.0.1:9000
export MINIO_ACCESS_KEY=minioadmin
export MINIO_SECRET_KEY=readygo123
export REDIS_URL=redis://mediaforge:readygo123@127.0.0.1:6379/0
export APP_SECRET_KEY="$(openssl rand -hex 32)"
```

`APP_SECRET_KEY` 是 AI 连接密钥（各平台 API Key）在数据库中加密存储的主密钥，长度至少 16
个字符。它必须**生成一次后长期固定**，不能每次启动随机生成：一旦更换，之前用旧密钥加密写入
`ai_connection_secrets` 表的所有密钥都将无法解密，AI 调用随之失效。上面的 `openssl rand -hex 32`
仅用于**首次生成**，生成后应把结果固定写入 `config/.env`、systemd `Environment=` 或 Secret Manager，
后续启动直接复用同一个值。多 worker / 多副本部署时，所有进程也必须共享同一个 `APP_SECRET_KEY`，
否则一个进程加密的密钥另一个进程无法解密。确需轮换密钥时，须先用旧密钥解密再用新密钥重新加密迁移，
不能直接替换。

如果 Redis 使用 ACL 用户而不是默认用户，该用户还需要发布订阅权限（跨进程 WebSocket 和 Provider 配置通知会使用 Pub/Sub）：

```text
ACL SETUSER mediaforge +publish +subscribe +unsubscribe
```

启用画布任务 worker 或恢复扫描时，该用户还必须拥有 Redis Streams 命令权限，
否则应用会在启动时无法创建 `canvas-workers` 消费组。可以按部署所需的最小范围授予：

```text
ACL SETUSER mediaforge +@read +@write +@stream +eval
```

API-only 副本（`CANVAS_TASK_WORKER_ENABLED=false` 且
`CANVAS_TASK_RECOVERY_ENABLED=false`）不会初始化消费组，因此不需要 `@stream` 权限。

应用检测到 `SUBSCRIBE` 被 ACL 拒绝时会自动降级为定时刷新 Provider 配置，但 WebSocket 跨进程事件仍需要 `publish/subscribe` 权限。

在 API 设置页面配置 AI 连接的 Base URL、API Key、模型和资源。连接、模型与资源保存在
PostgreSQL；API Key 加密保存在 `ai_connection_secrets` 表，保存前需配置固定的 `APP_SECRET_KEY`。
当前 AI 连接执行链路不会从旧的 `COMFLY_API_KEY`、`MODELSCOPE_API_KEY`、`RUNNINGHUB_API_KEY`
环境变量读取密钥；仅保留这些旧变量不能完成供应商配置。

ComfyUI 地址同样在 API 设置页面作为 `comfyui` 连接配置，保存在数据库中。

可选配置包括 `PUBLIC_BASE_URL`、`PUBLIC_MEDIA_BASE_URL`、`CHAT_MODEL`、`IMAGE_MODEL`、`MINIO_SECURE` 等。

## 前端构建

前端采用源码目录加构建产物的方式运行。`static/dist/` 被 `.gitignore` 忽略，页面会直接加载构建后的模块，因此部署前必须完成构建：

```bash
cd frontend
npm ci
npm run build
```

`npm run build` 会一次性构建页面注册表中的全部前端页面（当前共 23 个页面）及共享运行时模块。

修改 `frontend/src/` 下的模块后，都要重新执行 `npm run build`。否则页面可能继续加载旧的 `static/dist/` 文件。

构建完成后可运行前端测试：

```bash
cd frontend
npm test
```

## 后端代码规范（Ruff）

后端使用 [Ruff](https://docs.astral.sh/ruff/) 做代码检查和格式化，版本固定在 `pyproject.toml` 的
`dev` 依赖组中，配置位于 `[tool.ruff]`。首次使用先执行 `uv sync` 安装开发依赖。

```bash
# 格式化（修改文件）
uv run ruff format .

# 仅检查格式，不修改文件（适合 CI）
uv run ruff format --check .

# 代码检查
uv run ruff check .

# 按规则统计告警数量
uv run ruff check . --statistics
```

当前约定：

- 行宽 120，双引号，目标版本 Python 3.11。`E501`（行过长）已关闭，因为 SQL 和面向 LLM 的
  `Field(description=...)` 文本需要保持完整。
- 启用规则为 `E`、`W`、`F`、`I`（pycodestyle、pyflakes、导入排序）。`__init__.py` 豁免 `F401`/`F403`，
  因为这些文件用于再导出。
- 已排除 `static/`、`frontend/`、`data/`、`logs/`、`skills/`。
- 全量格式化已经完成，新代码提交前请执行 `uv run ruff format <改动的文件>`。

`ruff check` 目前仍有一批历史告警（主要是 `I001` 导入排序、`F401` 未使用导入、`E402` 导入位置、
`F841` 未使用变量）。它们不影响运行，需要分批清理：

- `uv run ruff check --fix <文件>` 会自动修复导入排序等安全项。
- **不要对全库直接执行 `--fix`**：`F401` 会删除"未使用"的导入，而部分导入用于再导出，或被测试通过
  `monkeypatch` 按模块路径引用，自动删除可能破坏行为。修复后务必运行 `uv run pytest`。
- 不要使用 `--unsafe-fixes`，除非逐项审查了 diff。

全量格式化产生的大批改动会影响 `git blame`。提交该次格式化时，把提交哈希追加到根目录
`.git-blame-ignore-revs`，并执行一次：

```bash
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

之后 `git blame` 会跳过这次纯格式化提交。

## 版本更新与发布

当前应用版本记录在根目录 `VERSION` 文件中。发布新版本时，在项目根目录执行：

```bash
# 递增 VERSION 的补丁号并重建前端
./scripts/rebuild-frontend.sh

# 检查改动
git diff --check
git status
```

脚本要求 `VERSION` 使用 `X.Y.Z` 格式，并只递增最后一位，例如 `1.3.7` 变为
`1.3.8`。首次构建或 `package-lock.json` 变更后，仍需先在 `frontend/` 中运行
`npm ci`。

提交发布代码时，`VERSION` 必须和源码一起提交。页面路由会读取该文件并为静态资源注入版本参数，用于浏览器缓存更新；只修改版本号不会重新生成前端代码，修改前端代码也不会自动更新版本号。

生产环境不需要每次重启都执行 npm 命令。推荐在 CI/CD 或 Docker 镜像构建阶段执行 `npm ci && npm run build`，然后将生成的 `static/dist/` 一起打入发布包或镜像。若采用“同步源码到服务器”的发布方式，则每次前端代码发布前都必须在服务器执行上述构建流程。

### 数据备份

使用 `scripts/backup_services.py` 可一次性备份 PostgreSQL、Redis 和 MinIO 三个存储桶。脚本从
`DATABASE_URL`、`REDIS_URL`、`MINIO_*` 环境变量读取连接信息，将每次备份写入带 UTC 时间戳的目录，
并生成 `manifest.txt` 与 `SHA256SUMS`。Redis 统一使用管理员账号生成原子 RDB 快照，需要
`REPLCONF`/`SYNC` 权限。默认保留 14 天，可通过参数调整：

```bash
python scripts/backup_services.py --output-dir /var/backups/mediaforge --retention-days 30
```

Redis 备份必须提供管理员连接串：

```bash
python scripts/backup_services.py --only redis \
  --redis-admin-url 'redis://admin:password@127.0.0.1:6379/0'
```

也可通过 `REDIS_ADMIN_URL` 环境变量传入，避免将密码写入命令历史。未提供管理员连接串时，脚本会直接失败。

也可以只备份单个服务，例如 `--only postgres`。备份主机需安装 `pg_dump`、`redis-cli`；备份目录应使用独立磁盘或远端同步存储，并定期执行恢复演练。

## 启动服务

### 开发模式

```bash
docker compose -f config/dev/compose.yml up -d --build
```

开发操作和数据迁移注意事项见上文“开发环境配置”。

### 生产模式

```bash
uv run uvicorn main:app --host 0.0.0.0 --port 3000 --workers 1
```

画布生成任务使用 Redis Streams 持久化。单进程部署保持默认即可；多 API
worker 部署时，API 进程必须关闭任务消费和恢复扫描，并单独启动一个或多个
任务 worker：

```bash
# API 副本：只处理 HTTP/WebSocket
CANVAS_TASK_WORKER_ENABLED=false CANVAS_TASK_RECOVERY_ENABLED=false \
  uv run uvicorn main:app --host 0.0.0.0 --port 3000 --workers 2

# 独立任务进程：消费 Redis Streams、接管崩溃 worker 的 pending 消息并恢复排队任务
RUN_BACKGROUND_MAINTENANCE=false uv run python -m app.workers.canvas
```

相关 Redis 参数可通过环境变量调整：`REDIS_CANVAS_TASK_LEASE_SECONDS`、
`REDIS_CANVAS_TASK_PENDING_CLAIM_IDLE_MS`、`REDIS_CANVAS_TASK_DISPATCH_TTL_SECONDS`
和 `REDIS_CANVAS_TASK_STREAM_MAXLEN`。pending 接管阈值应大于正常任务启动前的
最大停顿时间，且不要小于租约刷新间隔。

单个 worker 进程默认同时消费 100 个画布任务。一次生成多张图会创建一个父任务和
多个独立的图片子任务；子任务分别由 worker 调度，父任务聚合整体结果。多 worker 消费可通过
`CANVAS_TASK_WORKER_CONCURRENCY` 显式调整；实际提交到同一 AI Provider 的并发仍受
`AI_PROVIDER_MAX_CONCURRENCY`（默认 100）和相应的分 Provider 配置限制。
当 worker 并发提高时，`REDIS_MAX_CONNECTIONS` 应至少高于 worker 数量，并为
认证、恢复和其它 Redis 操作预留连接。

任务 worker 的租约值是一次执行一换的 fencing token。任务状态和结果仅允许当前 token
通过 Redis 原子脚本写入；已失租的 worker 即使随后返回，也不会覆盖接管者的结果。对于不支持
查询上游任务 ID 的供应商，`running` 任务在 worker 失联后会标记为 `interrupted`，不会自动重投，
以避免重复生成和计费。上游请求同时携带稳定的 `Idempotency-Key`（HTTP 请求 ID 或画布任务 ID）。

模型使用权限统一在 API 提交任务或受理 Agent 命令前校验。权限配置以 PostgreSQL
`app_settings.access_control` 为准，各 API 进程在读取权限时查询数据库版本；版本变化后
重新加载配置，无需重新登录或重启服务。数据库读取失败时不会沿用旧权限放行。
已受理任务保留提交时的执行许可，后续授权或撤权只影响新提交；worker 不再复查用户的
页面、模型权限，但仍检查资源是否启用、任务归属、取消状态、运行预算和有效参数。
用户主动重试失败任务时重新校验模型权限。页面权限继续控制已有菜单和页面入口，
不额外绑定到通用生成 API。Agent 在确认计划时校验实际执行的模型（含确认参数修改），
并将模型稳定 ID 和执行快照随命令保存，后台不会重新选择默认模型；画布内容变化后需重新确认。

AI Provider 默认通过 Redis 进行跨进程限流与熔断。可按 Provider 设置
`AI_PROVIDER_<ID>_REQUESTS_PER_WINDOW`、`AI_PROVIDER_<ID>_USER_REQUESTS_PER_WINDOW`、
`AI_PROVIDER_<ID>_CIRCUIT_FAILURE_THRESHOLD` 和
`AI_PROVIDER_<ID>_CIRCUIT_COOLDOWN_SECONDS`；全局同名变量可作为默认值。

Provider 配置保存后会通过 Redis 立即使各进程缓存失效；
`PROVIDER_CONFIG_CACHE_REFRESH_SECONDS`（默认 30 秒）是 Pub/Sub 短暂断线时的最终一致性兜底。
Provider 设置页会携带配置版本进行条件保存；多位管理员同时修改时，后提交的一方会收到冲突提示，
必须刷新后重新合并，避免静默覆盖。该版本锁当前保护 Provider 元数据；API Key 仍由受权限保护的
环境配置管理，生产部署应把它们进一步迁入 Secret Manager 或加密数据库字段。

Provider Base URL 只能直接指向公网可路由地址。服务会在每次建立 TCP 连接时重新解析并固定
该次连接使用的 IP，以阻断 DNS 重绑定；已废弃的 `AI_PROVIDER_ALLOWED_HOSTS` 不再放行内网地址。
确需访问私有上游时，应配置受控出网代理 `AI_OUTBOUND_PROXY=http://proxy.example:3128`，并由该代理
实施目标地址 allowlist、DNS 解析与重定向校验；不要将它指向未经隔离的通用代理。

生产部署统一使用单机多容器方案（API、画布 Worker、PostgreSQL、Redis、MinIO），
共享宿主机内存，不设置容器内存限额。完整步骤见
[生产环境完整部署方案](docs/生产环境完整部署方案.md)，配置位于 `config/deploy/`。
上面的直接运行命令用于开发和排障，生产环境不要同时启用旧 systemd 应用和容器应用。

## 启动验证

```bash
# 存活检查
curl http://127.0.0.1:3000/health/live

# 就绪检查：PostgreSQL、Redis、MinIO 均应可达
curl http://127.0.0.1:3000/health/ready

# Prometheus 指标
curl http://127.0.0.1:3000/metrics
```

服务就绪后访问 `http://<服务器IP>:3000/`。首次访问可能会跳转到登录页。

## 可选外部服务

使用本地 ComfyUI 工作流时，在 ComfyUI 目录启动：

```bash
python main.py --listen 0.0.0.0 --port 8188
```

然后在 API 设置页面创建并启用 `comfyui` 连接，Base URL 填写应用可访问的地址，
例如 `http://192.168.80.21:8188`。多个实例创建多个连接，并将工作流资源关联到对应连接。
工作流执行使用指定连接；素材上传与查找从数据库读取已启用的 ComfyUI 连接。

旧环境升级时，先将原 `COMFYUI_INSTANCES` 地址逐一录入数据库连接并关联工作流资源，
再验证上传和执行。该环境变量不再读取，不会自动导入；原有 `comfyui` 连接可直接复用。
Docker 内的 `127.0.0.1` 指向容器自身，外部 ComfyUI 必须填写容器可访问的地址。

## 常见问题

| 现象 | 排查 |
|------|------|
| `connection refused`（5432/6379/9000） | 检查 PostgreSQL、Redis、MinIO 是否启动 |
| `/health/ready` 返回 503 | 查看返回的 `components` 字段，检查对应连接配置 |
| 页面模块 404 或仍显示旧逻辑 | 确认执行了 `cd frontend && npm run build`，并检查 `static/dist/` |
| `npm ci` 失败 | 检查 `package.json` 与 `package-lock.json` 是否同步 |
| API 调用失败 | 检查 API 设置中的连接、模型和 API Key，以及 `APP_SECRET_KEY` 是否与保存密钥时一致 |

日志默认位于：`logs/app.log`、`logs/access.log`、`logs/error.log`、`logs/audit.log` 和 `logs/task.log`。

## 项目结构

```text
├── main.py              # 主服务入口
├── app/                 # 后端配置、模型、路由和服务
├── config/              # 运行环境 .env（应用只读）、dev/、deploy/、monitoring/
├── frontend/            # 前端源码、构建脚本和测试
├── static/              # 页面与静态资源
├── static/dist/         # 前端构建产物，不入库
├── workflows/           # ComfyUI 工作流
├── data/                # 本地数据
├── logs/                # 运行日志
├── scripts/             # 运维和迁移脚本
├── tests/               # 后端测试
├── pyproject.toml       # Python 依赖配置
├── frontend/package-lock.json # 前端依赖锁定文件
└── VERSION              # 应用版本
```

更细的基础设施安装说明仍保留在 [`docs/`](docs/) 目录中。
