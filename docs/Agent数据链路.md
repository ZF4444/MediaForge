# Canvas Agent 前后端数据链路

本文帮助快速理解画布 Agent 从“发消息”到“生图任务入队”的完整数据流。内容来自阅读代码，未做运行时抓取。
图使用 Mermaid，可在 GitHub 和 VS Code（Markdown Preview Mermaid Support 插件）中渲染。
文中不写行号，请用函数名搜索定位。

涉及的主要文件：

| 位置 | 作用 |
|------|------|
| `frontend/src/canvas/agent/agent-panel.js` | 聊天框、发消息、点确认（`confirm()`） |
| `frontend/src/canvas/agent/agent-plan.js` | 把计划渲染成确认卡片（`planValues`、`config`、`collectOverrides`） |
| `app/routers/canvas_agent.py` | HTTP 入口，以及确认、授权、执行的主流程 |
| `app/workers/agent_commands.py` | 命令 Worker，领取并执行命令 |
| `app/services/canvas_agent/canvas_adapter.py` | 计划转补丁（`semantic_plan_to_patch`） |
| `app/services/canvas_agent/canvas_executor.py` | 把补丁写入画布节点（`apply_patch`） |
| `app/services/canvas_agent/canvas_task_dispatch.py` | 从节点组装任务并入队（`submit_run_requests`） |
| `app/services/canvas_agent/schemas.py` | `SemanticPlan`、`SemanticNode`、`PatchOperation` 等数据结构 |

## 1. 组件关系

API 进程只受理请求并写入命令。规划和执行都在命令 Worker 中异步完成，前端通过事件流看到结果。

```mermaid
flowchart TB
    subgraph Browser["浏览器 frontend/src/canvas/agent"]
        Panel["agent-panel.js<br/>聊天、确认"]
        Plan["agent-plan.js<br/>确认卡片、收集修改"]
        Client["agent-client.js<br/>HTTP 调用"]
    end

    subgraph API["API 进程 app/routers/canvas_agent.py"]
        Route["路由<br/>校验权限、写命令、立即返回 operation_id"]
    end

    subgraph DB["PostgreSQL"]
        Ops[("canvas_agent_operations<br/>命令队列")]
        Plans[("canvas_agent_plans<br/>计划，按 version")]
        Nodes[("smart_canvas_nodes<br/>画布节点")]
    end

    CmdWorker["命令 Worker<br/>app/workers/agent_commands.py<br/>LangGraph：模型加工具"]
    Redis[["Redis Streams<br/>画布任务队列"]]
    TaskWorker["画布任务 Worker"]
    Provider["供应商<br/>API 生图 / RunningHub"]

    Panel --> Client --> Route
    Plan --> Panel
    Route -->|写命令| Ops
    Ops -->|领取| CmdWorker
    CmdWorker --> Plans
    CmdWorker --> Nodes
    CmdWorker -->|入队| Redis --> TaskWorker --> Provider
    CmdWorker -.->|事件流| Panel
```

## 2. 一次“规划、确认、生图”的时序

确认阶段的第 3 到 6 步发生在 API 进程里，第 7 步起在命令 Worker 里。
Worker 收到 `execution_patch` 时直接使用它，不会重新把计划转成补丁，因此实际生效的补丁由 API 进程在确认时生成。

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant F as 前端
    participant A as API 进程
    participant W as 命令 Worker
    participant D as PostgreSQL
    participant Q as Redis 任务队列

    rect rgb(240, 245, 255)
    Note over U,Q: 规划阶段
    U->>F: 发送消息
    F->>A: POST /runs/{id}/messages
    A->>D: 写命令 agent.message
    W->>D: 领取命令
    W->>W: LangGraph 调模型，读画布和能力表
    W->>W: 模型产出 SemanticPlan
    W->>W: _hydrate_plan_nodes 补全节点快照
    W->>D: 保存计划，run = awaiting_confirmation
    W-->>F: 事件：plan 就绪
    F->>F: planValues 渲染确认卡片
    end

    rect rgb(255, 247, 235)
    Note over U,Q: 确认阶段
    U->>F: 修改参数，点确认
    F->>F: collectOverrides 收集 node_overrides
    F->>A: POST /runs/{id}/confirm
    A->>A: 1 _confirmed_plan 合并 node_overrides
    A->>A: 2 semantic_plan_to_patch 计划转补丁
    A->>A: 3 _authorize_agent_plan 模拟补丁，校验模型权限，追加固定模型更新
    A->>D: 写命令 agent.confirm，附 execution_patch 和 canvas_fingerprint
    W->>D: 领取命令
    W->>W: _apply_confirmation_overrides 再合并一次并保存计划
    W->>W: _execute_approved_canvas_patch 使用已有 execution_patch
    W->>D: apply_patch_idempotently 事务内写节点
    W->>D: submit_run_requests 从落库后的节点读参数
    W->>Q: create_canvas_task 并入队
    W-->>F: 事件：tasks.queued
    end
```

## 3. 同一个节点的数据形状

同一个节点在链路上有 6 种形状，每个箭头都是一次手写转换。合并规则不统一，涉及
`_deep_merge`、`_overlay_params`、`_merge_existing_params`、`_merge_confirmed_params` 和执行器的浅合并 `_apply_node_params`。

```mermaid
flowchart TD
    S1["SemanticNode<br/>模型产出<br/>params.runSettings.prompt、ratio 等"]
    S2["计划节点快照<br/>_hydrate_plan_nodes<br/>画布节点反向翻译成语义节点"]
    S3["卡片 values<br/>前端 planValues<br/>复制完整 runSettings"]
    S4["计划 node.params<br/>_confirmed_plan 合并 node_overrides 后"]
    S5["PatchOperation<br/>op、node_id、params、content"]
    S6["画布节点 data_json<br/>平铺字段加 runSettings<br/>text、promptDraftText、runSettings.prompt"]
    S7["任务 request<br/>API：prompt、n、run_settings<br/>RunningHub：nodeInfoList"]

    S1 --> S2 --> S3
    S3 -->|"node_overrides"| S4
    S4 -->|"semantic_plan_to_patch"| S5
    S5 -->|"canvas_executor"| S6
    S6 -->|"submit_run_requests"| S7
```

## 4. 补丁操作实际写入节点的内容

确认卡片编辑的是节点的完整配置，但每种操作只写其中一部分。读代码时可对照下表判断某个修改会不会落地。

| 操作 | 写提示词 | 写 params | 备注 |
|------|---------|-----------|------|
| `add_node`（`create_node` 步骤） | 是 | 是 | 参数随新节点一起写入 |
| `update_node_params` | 是，仅当 `runSettings.prompt` 与节点当前值不同 | 是 | 浅合并，整体替换 `runSettings` |
| `replace_node_content` | 是 | **否** | 只调用 `_sync_prompt_fields` |
| `run_node` | 否 | **否** | 只记录运行请求，随后从落库后的节点读参数 |
| 固定模型的 `update_node_params` | 否 | 是 | 由 `_authorize_agent_plan` 为 API 生图节点追加，使用画布旧值加 `model_id`，排在补丁末尾 |

RunningHub 节点（`resource_id` 存在或 `engine == "runninghub"`）在 `_authorize_agent_plan` 中跳过固定模型更新。

## 5. 已知问题（截至本文编写时未修复）

计划为 `replace_node_content` 加 `run_node`，或只有 `run_node` 时，用户在确认卡片里修改的生图参数不会写入节点：

- `replace_node_content` 和 `run_node` 都不写 params（见上表）。
- API 生图节点还会被末尾的固定模型更新用画布旧值再覆盖一次。
- 结果是任务使用节点原有参数，表现为“修改后变回默认参数”。

计划为 `canvas.create_node` 或 `canvas.update_node_params` 时，参数会写入。

## 6. 阅读顺序建议

1. `app/routers/canvas_agent.py`：`confirm_agent_plan`，然后是 `execute_confirm_command`，对照第 2 节。
2. `canvas_adapter.py`：`semantic_plan_to_patch`，看计划如何变成补丁。
3. `canvas_executor.py`：`apply_patch`，对照第 4 节的表。
4. 前端：`agent-panel.js` 的 `confirm()`，再看 `agent-plan.js` 的 `config()` 和 `planValues()`。
