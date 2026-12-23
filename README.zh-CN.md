# Poros

**面向 AI Agent 的开源职位搜索引擎。**

[English](README.md) | [简体中文](README.zh-CN.md)

Poros（πόρος —— 古希腊语，意为*通道*、*资源*或*出路*）是一个与具体 Agent 平台无关的多 Provider 职位搜索引擎，同时提供 [Model Context Protocol](https://modelcontextprotocol.io/)（MCP）服务。它帮助 AI Agent 通过统一的结构化接口，在多个独立搜索源上发现、聚合、过滤、去重并排序职位机会，而无需把上游 API 凭证交给外部 Agent。

本地搜索不依赖数据库、Web 服务或 LLM Key。Cloudflare Workers 仅用于可选的远程 MCP 与凭证隔离；CLI 与离线使用并不需要它们。

[![M8ven Score](https://m8ven.ai/badge/mcp/zhyd1997-poros-hzcg9u?variant=verified)](https://m8ven.ai/mcp/zhyd1997-poros-hzcg9u?s=readme)
[![Quality & Security](https://github.com/zhyd1997/poros/actions/workflows/quality.yml/badge.svg)](https://github.com/zhyd1997/poros/actions/workflows/quality.yml)
[![CodeQL](https://github.com/zhyd1997/poros/actions/workflows/codeql.yml/badge.svg)](https://github.com/zhyd1997/poros/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.5.4-informational.svg)](package.json)
[![MCP](https://img.shields.io/badge/MCP-stdio%20%7C%20Streamable%20HTTP-black.svg)](docs/agents/README.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-5%2B-3178C6.svg)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020.svg)](docs/gateway/architecture.md)

> M8ven 徽章表示该 MCP 服务的第三方独立信任评分，**并不**代表 MCP 规范维护方或任何 AI 平台的官方认证。

---

## 为什么选择 Poros？

面向 Agent 的职位发现往往分散且脆弱：

| 问题 | 常见后果 | Poros 如何应对 |
| --- | --- | --- |
| 搜索源碎片化 | Agent 需自行对接多个招聘板、ATS 与网页索引 | 一套请求 schema 覆盖多个 Provider |
| 重复职位 | 同一岗位出现在多个平台 | 跨来源规范 URL 去重，并保留证据感知合并 |
| 元数据不一致 | 日期、远程、雇佣类型缺失或互相矛盾 | 认识论语字段状态（`confirmed` / `inferred` / `unknown` / `conflicting`）与时间窗口 |
| 重复工具调用 | 每个宿主都要重做多 Provider 扇出 | 并发编排，共享排序与诊断信息 |
| API 消耗不可控 | 无限重试与过大分页浪费额度 | 可配置请求预算、截止时间、重试与取消 |
| 工具输出过大 | 搜索结果截断或撑爆 Agent 上下文 | MCP 响应投影与 UTF-8 字节预算 |
| 凭证暴露 | 上游 Key 落入 Agent 沙箱或对话日志 | Trusted Provider Gateway 用作用域 Bearer Token 隔离密钥 |

Poros 补强 Agent 的推理能力，而不是取代它。宿主内存、偏好判断与最终筛选仍由 Agent 负责；Poros 执行有界、确定性的搜索，并返回带溯源的结果。

**重要：** Poros **不保证**每条返回结果仍在招、足够新或完全准确。上游数据可能过期、残缺或冲突；系统会暴露不确定性，而不是伪造确定性。

---

## 核心能力

- **多 Provider 搜索** — 一次运行即可扇出到网页发现、职位 API 与 ATS
- **统一 Schema** — CLI、MCP 与嵌入复用同一版请求/结果信封
- **并发执行** — 可中止调度，支持每 Provider 与总请求预算
- **跨来源去重** — 合并重复职位，同时保留独立来源证据
- **可解释排序** — 确定性加权分数与贡献拆解
- **能力感知过滤** — 仅在召回安全时向上游下推过滤；否则本地评估
- **时间核验** — 发布时间窗口、相对日期调和，以及可选公开页核验
- **溯源与证据** — 每条机会保留来源、证据片段与检索元数据
- **显式不确定性** — 冲突或不完整字段通过 `fieldStates` 与 `matchStatus` 可见
- **搜索范围编排** — `exa` / `firecrawl` 支持合并或按 scope 执行
- **故障隔离** — 单个超时或未授权 Provider 只产生部分结果，不会整体失败
- **超时、重试与取消** — 截止时间感知重试；区分超时与取消停止原因
- **MCP 投影与字节预算** — `compact` / `standard` / `full`，以及建议的 8–64 KiB 预算（`v0.3.3+`）
- **凭证隔离** — Gateway 模式避免上游 API Key 进入 Agent 环境
- **可选 LLM 扩展** — 确定性 mock 扩展器或 OpenAI 兼容 HTTPS 扩展
- **可移植 Agent Skill** — 平台无关工作流见 [`skills/poros/SKILL.md`](skills/poros/SKILL.md)
- **无数据库核心** — `@workspace/core` 无需 Prisma、Supabase 或 Web 应用

---

## 支持的搜索 Provider

注册表源：[`packages/providers/src/catalog.ts`](packages/providers/src/catalog.ts)。下表所列适配器均已**实现**且通过**离线契约验证**。在线（live）检查需显式启用并提供凭证，本文不将其宣称为 CI 已验证。

### 网页搜索与发现

| Provider | 凭证 | 说明 |
| --- | --- | --- |
| Exa | `EXA_API_KEY` | Scope 策略、域名允许/阻止列表 |
| Firecrawl | `FIRECRAWL_API_KEY` | 基于 `/v2/search` 的范围发现 |
| SerpApi | `SERPAPI_API_KEY` 或 `SERPAPI_KEY` | Google Jobs；默认超时更长 |

### 职位搜索 API

| Provider | 凭证 | 说明 |
| --- | --- | --- |
| Headcount Labs | `HEADCOUNTLABS_API_KEY` | 证据中含 ODbL 归属信息 |
| Jobo | `JOBO_API_KEY` | 支持正式或沙箱 Key |
| JobPostings | `JOBPOSTINGS_API_KEY` | 默认偏向雇主 ATS 直发 |
| JobsPipe | `JOBSPIPE_API_KEY` 或 `sandbox: true` | 提供免 Key 沙箱 |
| TheirStack | `THEIRSTACK_API_KEY` | 强制上游日期/公司约束 |

### 申请人跟踪系统（ATS）

| Provider | 凭证 | 说明 |
| --- | --- | --- |
| Greenhouse | 无需（公开 Board） | 需配置 `options.boards` |

### 开发与测试

| Provider | 凭证 | 说明 |
| --- | --- | --- |
| Mock | 无 | 合成夹具；生产 Gateway 主体中禁用 |

### 未支持 / 已阻止

| Provider | 状态 |
| --- | --- |
| HiringCafe | **未实现** — 无独立商用 REST API；个人使用条款限制再分发 |

各 Provider 的过滤能力、覆盖范围、新鲜度与数据质量不同。完整能力矩阵见 [`docs/providers.md`](docs/providers.md)。

---

## 架构

Poros 将面向 Agent 的入口、Core 编排，以及可选的凭证隔离清晰分开。

```mermaid
flowchart TB
  subgraph Agents["外部 AI Agent"]
    Skill["Poros Agent Skill<br/>skills/poros/SKILL.md"]
    Host["宿主内存与推理"]
  end

  subgraph Entry["入口"]
    CLI["CLI<br/>apps/cli"]
    Stdio["本地 stdio MCP<br/>apps/mcp-local"]
    Worker["远程 Streamable HTTP MCP<br/>apps/mcp-worker"]
  end

  Runtime["共享 Agent Runtime<br/>@workspace/agent-runtime"]
  Core["Poros Core<br/>@workspace/core"]
  Adapters["Provider 适配器<br/>@workspace/providers"]
  LLM["可选 LLM 扩展<br/>@workspace/llm"]

  subgraph Modes["执行模式"]
    Direct["Direct 模式<br/>本地凭证"]
    Gateway["Gateway 模式<br/>作用域 Bearer Token"]
  end

  subgraph CF["Cloudflare 生产边界（可选）"]
    GW["Trusted Provider Gateway<br/>apps/gateway"]
    SB["Service Binding 或 HTTPS"]
    Auth["Bearer 或 OAuth 委托"]
    Secrets["Secrets Store"]
    RL["速率限制"]
    DO["Durable Object 配额"]
  end

  Upstream["上游搜索 API"]

  Host --> Skill
  Skill --> CLI
  Skill --> Stdio
  Skill --> Worker
  CLI --> Runtime
  Stdio --> Runtime
  Worker --> Runtime
  Runtime --> Core
  Core --> Adapters
  Core -.-> LLM
  Adapters --> Direct
  Adapters --> Gateway
  Direct --> Upstream
  Gateway --> SB
  Worker --> SB
  SB --> GW
  GW --> Auth
  Auth --> Secrets
  Auth --> RL
  Auth --> DO
  GW --> Upstream
```

- **Direct 模式** — CLI 默认。在本地实例化 Provider；上游 Key 留在进程环境中。
- **Gateway 模式** — MCP 默认。经 `apps/gateway` 执行 Provider 操作。Bearer 客户端持有作用域主体 Token。OAuth 客户端持有访问令牌，由 MCP Worker 签署短时委托。Gateway 配置缺失时**不会**静默回退到 Direct。
- **Fixture 模式** — MCP/Runtime 可选，用于离线合成搜索（`POROS_EXECUTION_MODE=fixture`）。

Cloudflare Workers、Durable Objects 与 Secrets Store 用于自托管 Gateway / 远程 MCP 部署，并非每次 Poros 运行都需要。

详情：[`docs/architecture.md`](docs/architecture.md)、[`docs/gateway/architecture.md`](docs/gateway/architecture.md)、[`docs/oauth.md`](docs/oauth.md)。

---

## 快速开始

**运行要求：** Node.js `>=22.21.1`，pnpm `12.26.0`（见根目录 [`package.json`](package.json)）。

```sh
git clone https://github.com/zhyd1997/poros.git
cd poros
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
```

### 1. 离线 Mock 搜索（无需 API Key）

```sh
pnpm poros search "Frontend" --providers mock --format json
```

Mock Provider 返回合成职位，便于在不消耗额度的情况下探索 Schema 与 CLI 输出。

### 2. 真实 Provider 搜索（占位凭证）

```sh
export EXA_API_KEY="your-exa-api-key"
pnpm poros search "TypeScript Engineer" --providers exa --remote --limit 10 --format json
```

或连接自托管 Gateway（CLI 环境无需上游 Key）：

```sh
export POROS_EXECUTION_MODE=gateway
export POROS_GATEWAY_URL="https://gateway.example.com"
export POROS_GATEWAY_TOKEN="pgw_your_scoped_token"
pnpm poros search "Frontend Engineer" --providers exa,jobspipe --format json
```

### 3. 本地 MCP 服务

```sh
pnpm --filter poros-mcp... build
POROS_EXECUTION_MODE=fixture pnpm poros-mcp
```

Stdio MCP 默认使用 Gateway 模式。离线探索用 `fixture`；本地已有上游 Key 时可用 `direct`。切勿把凭证放入工具参数。

更多 CLI 参数与配置：[`docs/cli.md`](docs/cli.md)。

---

## MCP 集成

Poros 支持两种传输：

| 传输 | 包 | 典型场景 |
| --- | --- | --- |
| 本地 stdio | `apps/mcp-local`（`pnpm poros-mcp`） | IDE Agent 与本地沙箱 |
| 远程 Streamable HTTP | `apps/mcp-worker` | 经 HTTPS 的托管 Agent。默认 Bearer。运营方启用后可用 OAuth 或混合模式 |

共享工具注册位于 `@workspace/mcp-server`。若现有 MCP 客户端配置仍指向 `apps/mcp/bin/poros-mcp`，请改为 `apps/mcp-local/bin/poros-mcp`。`poros-mcp` 可执行文件名保持不变。

### 工具

| 工具 | 用途 |
| --- | --- |
| `poros_search` | 执行结构化多 Provider 职位搜索 |
| `poros_list_providers` | 发现可用、未授权、禁用与已阻止的 Provider |
| `poros_validate_request` | 在消耗额度前校验搜索请求 |
| `poros_get_capabilities` | 查看过滤能力、执行边界、投影与认证要求 |

### 响应投影（`v0.3.3+`）

| 投影 | 适用场景 |
| --- | --- |
| `compact` | Agent 上下文紧张时 — 保留稳定 ID、资格字段、URL 与不确定性（推荐默认） |
| `standard` | 需要有界摘要与证据，但不需要完整信封 |
| `full` | 需要完整结果形状（未设置 `response.projection` 时的默认） |

调用方可设置 `response.maxResponseBytes`（建议档位：`8192`、`16384`、`32768`、`65536`）。Poros 按完整 JSON-RPC + SSE 线缆载荷裁剪完整机会条目，**不会**在 JSON 对象中间截断。

### 最小远程 MCP 配置（占位符）

```json
{
  "mcpServers": {
    "poros": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer pgw_your_scoped_token"
      }
    }
  }
}
```

各宿主的配置字段名可能不同。上面的 JSON 是 Bearer 路径。ChatGPT 使用 OAuth，而不是把 Token 贴进配置：填写以 `/mcp` 结尾的 HTTPS 地址并允许动态客户端注册。Gateway 主体 Token 只在 Poros 同意页输入。

| 方式 | 适用情况 |
| --- | --- |
| Bearer | 客户端能设置静态 `Authorization` 头。这是默认方式，既有 Token 继续有效 |
| OAuth 2.1 | 客户端自行注册并能打开浏览器。已实现 PKCE `S256` 与动态客户端注册。ChatGPT 走这条路径 |
| 混合 | 同一个 MCP 地址必须同时接受两种凭证。旧 Token 必须以 SHA-256 摘要列入名单 |

指南：[`docs/agents/README.md`](docs/agents/README.md)、[`docs/agents/remote-mcp.md`](docs/agents/remote-mcp.md)、[`docs/agents/chatgpt.md`](docs/agents/chatgpt.md)、[`docs/agents/muse.md`](docs/agents/muse.md)、[`docs/oauth.md`](docs/oauth.md)、[`docs/troubleshooting.md`](docs/troubleshooting.md)。详细运维文档为英文。

---

## AI Agent 兼容性

图例：**已验证**（离线 / 生产初始化另有说明）· **协议兼容** · **有条件** · **不支持** · **计划中**。协议兼容不等于已验证的端到端宿主集成。

| 环境 | Stdio MCP | 远程 Streamable HTTP | Skill / CLI | 状态 |
| --- | --- | --- | --- | --- |
| CLI | — | Gateway HTTPS，不是 MCP OAuth | `pnpm poros` | **离线已验证** |
| 通用 MCP 客户端（官方 SDK） | 已验证（离线） | Bearer 与本地 OAuth 离线已验证。生产 `initialize` 仍是 v0.3.1 的 Bearer 结果 | 可移植 | **离线已验证** |
| ChatGPT | — | OAuth 与动态客户端注册 | 自定义连接 | **运营方报告：2026-12-11 生产 OAuth 连接并完成一次真实搜索** |
| ChatGPT Work | — | 同一组服务端点 | 自定义连接 | **未单独验证** |
| Cursor | 协议兼容（本地） | 产品内 Bearer 未验证。OAuth 未验证 | Skill + CLI | **协议兼容** |
| Cursor Cloud | 有条件 | 有条件。没有已记录的 OAuth 会话 | 有条件（Shell） | **有条件** |
| Grok Bot / Grok Build | 有条件（CLI） | v0.3.1 生产 Bearer `initialize` 已验证。完整工具流与 OAuth 未验证 | `.grok/skills/poros/` | **有条件** |
| Claude | 协议兼容 | Bearer 未验证。OAuth 未验证 | `.claude/skills/poros/` | **协议兼容** |
| Gemini | 无已记录会话 | OAuth 令牌刷新 | — | **运营者确认生产环境刷新成功，后续已认证请求正常（2026-12-19）** |
| Muse | 读取仓库后由 Muse 选择 | 读取仓库后由 Muse 选择 | 自定义连接 | **运营方报告。** 把仓库地址发给 Muse，它会完成接入。尚未记录真实搜索 |
| Codex | 协议兼容 | Bearer 未验证。OAuth 未验证 | Skill 目录 | **协议兼容** |
| Google Antigravity | 协议兼容 | 若支持 Bearer 则为有条件。OAuth 未验证 | Skills 目录 | **协议兼容** |

远程 MCP 默认使用 Bearer。启用 OAuth 不会取消该路径。上表记录已有证据，不把协议相似当作已验证。详见 [`docs/agents/README.md`](docs/agents/README.md)。

---

## Agent Skill

可移植 Poros Skill 位于 [`skills/poros/SKILL.md`](skills/poros/SKILL.md)。

外部 Agent 可以：

1. 从**自身**宿主内存读取偏好
2. 将支持的字段映射到 Poros 的 `filters` / `preferences` / `providerOptions`
3. 发现 Provider 与能力（`poros_list_providers`、`poros_get_capabilities`）
4. 在搜索前校验请求（`poros_validate_request`）
5. 解读不确定性、部分执行与响应限制
6. 在结果返回后，用自身推理处理主观标准（文化、公司阶段、薪资协商等）

核心搜索**不要求**候选人画像或 Agent 记忆数据库。

---

## 执行模式

| 模式 | CLI | 本地 MCP | 远程 MCP Worker | 凭证 | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| **Direct** | 默认 | 可选（`POROS_EXECUTION_MODE=direct`） | 不可用 | 本地环境中的上游 Provider API Key | 持有自有 Key 的本地开发 |
| **Gateway** | 可选（`--execution-mode gateway`） | 默认 | 必需 | 仅需 `POROS_GATEWAY_URL` + `POROS_GATEWAY_TOKEN` | Agent 与生产环境；隔离上游密钥 |
| **Fixture** | 不使用 | 可选（`POROS_EXECUTION_MODE=fixture`） | 不使用 | 无 | 离线 MCP 探索与测试 |

Gateway 模式**永不**静默回退到 Direct。Gateway 配置缺失或无效时会失败关闭（fail-closed）。

---

## 自托管

Poros 采用 MIT 许可，可端到端自托管：

1. **本地 CLI** — 通过 `apps/cli` 进行 Direct 或 Gateway 搜索
2. **本地 MCP** — 面向 IDE / 沙箱 Agent 的 stdio 服务
3. **Trusted Provider Gateway** — 在 Cloudflare Worker 中隔离 Secrets Store 凭证、主体认证、速率限制与 Durable Object 配额
4. **远程 MCP Worker** — Streamable HTTP 入口；经 Service Binding 或可移植 HTTPS 连接 Gateway
5. **作用域 Token** — `pnpm --filter @workspace/gateway token:generate`
6. **生产冒烟** — `pnpm smoke:mcp-production`（默认零付费上游请求）
7. **OAuth 发现冒烟** — 启用 OAuth 后运行 `pnpm --filter @workspace/mcp-worker smoke:oauth`

部署、认证与排障（英文）：

- [Gateway 运维](docs/gateway/operations.md) 与 [配置参考](docs/configuration.md)
- [OAuth 上线](docs/oauth.md) 与 [安全](docs/security.md)
- [远程 MCP](docs/agents/remote-mcp.md) 与 [故障排查](docs/troubleshooting.md)
- [Gateway API](docs/gateway/api.md) 与 [变更记录](CHANGELOG.md)

离线基准测试：[`docs/benchmarks.md`](docs/benchmarks.md)（`pnpm bench:offline`）。

运行 `pnpm eval:search` 可在本地评估 13 组合成场景，无需 API 密钥。JobsPipe 支持显式指定职位所在国家、资历、公司、排除词及上游总数。Exa 招聘子页发现和结构化信息补全默认关闭，开启后会占用现有请求预算并可能产生额外费用。抽取结果仅作为推断，远程职位的办公地点不能证明雇佣资格。参见[搜索质量与历史回放](docs/search-quality.md)。

Wrangler 不会把顶层变量或 KV 绑定自动复制到具名环境。启用 OAuth 时，必须在 `env.production` 中设置生产 issuer、audience 和 `OAUTH_KV`。仓库里的生产模板在此之前保持 Bearer。

本仓库**不**宣传已上线的托管商业 Poros 服务。请使用自有 Workers（或本地运行）与自有上游 Provider 账户进行部署。

---

## 安全与隐私

- 上游 API Key 仅在 Direct 模式或 Gateway Secrets Store 中解析，不会出现在 Agent 工具载荷中
- 作用域 Gateway Bearer 主体，含 Provider/操作白名单、过期与吊销
- 可选 OAuth 2.1，含 PKCE S256、动态客户端注册，以及短时 Gateway 委托。Bearer 仍是默认方式
- 失败关闭认证、边缘速率限制与每日 Durable Object 配额
- 对结果、诊断与可搜索内容进行密钥脱敏
- 有界的请求/响应大小，以及不可重置的单次请求截止时间
- 上游职位文本一律视为**不可信数据**，绝不当作指令
- 核心搜索引擎不强制持久化用户画像或搜索历史

Poros 不声称已完成第三方安全审计、合规认证、匿名性或绝对隐私保证。

---

## 技术栈

| 领域 | 技术 |
| --- | --- |
| 语言与 Monorepo | TypeScript、Node.js 22+、pnpm、Turborepo |
| 契约与校验 | Zod |
| HTTP 应用 | Hono v5（`apps/gateway`、`apps/mcp-worker`） |
| 边缘运行时 | Cloudflare Workers、Durable Objects、Secrets Store、Service Bindings |
| Agent 协议 | Model Context Protocol（`@modelcontextprotocol/server` v2） |
| 测试与质量 | Node.js test runner、Vitest（Workers）、`fast-check`（属性测试）、Oxlint / `oxc-parser`、Istanbul 与 V8 覆盖率 |

仓库中还包含继承自 starter kit 的 Next.js Web 工作区与 Prisma/Supabase 脚手架（`apps/web`、`packages/db`、`packages/ui`）。这些包**不是**已完成的职位搜索 SaaS 产品面；可运行的搜索引擎是 Core + Providers + CLI/MCP/Gateway。

---

## 路线图

**当前状态（`v0.5.4`）** — 共享 MCP Server 包、本地 stdio 传输拆分、Provider 超时上限收敛、首页更新与 CI 校验改进。[发布说明](CHANGELOG.md#054) · [质量报告](docs/quality/v0.5.3-quality-report.md)

**已完成里程碑**（见 [`docs/roadmap.md`](docs/roadmap.md)）：

- Phase 1.x — Core 引擎、Providers、CLI
- Phase 2.x — Trusted Provider Gateway 与安全加固
- Phase 3.x — Agent Runtime、MCP 传输、生产可靠性、面向 Agent 的响应、工程加固（`v0.3.4`）
- Phase 4.0 — OAuth 与既有主体授权、Gateway 请求签名委托、受限搜索配置和合成数据质量基准。[发布报告](docs/release-0.4.0.md)
- Phase 5.0 — 工程质量与可维护性：Core 引擎与结果处理重构、覆盖率与复杂度门禁、属性测试、安全扫描与并发负载测试（`v0.5.0`）。[质量文档](docs/quality/overview.md) · [发布报告](docs/release-0.5.0.md)

**计划 / 延后**（无发布日期或承诺）：

- ChatGPT Work，以及 Cursor、Cursor Cloud、Grok、Claude、Gemini、Codex 的产品内验证
- 更多搜索 Provider（在 API 与再分发条款允许时）
- 更深的时间核验与更广泛的 live Provider 验证
- 扩大已验证的 Agent 宿主集成
- 可选的 Web 搜索界面 / 已保存画像（独立于 Core）

---

## 贡献与许可证

欢迎通过 [GitHub Issues](https://github.com/zhyd1997/poros/issues)、[Pull Requests](https://github.com/zhyd1997/poros/pulls) 与 [Discussions](https://github.com/zhyd1997/poros/discussions) 参与贡献。

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
pnpm test
pnpm test:coverage
pnpm analyze:quality
pnpm security:scan
pnpm test:load
pnpm lint
pnpm typecheck
```

贡献约定见 [`AGENTS.md`](AGENTS.md)。CI 架构见 [`docs/ci.md`](docs/ci.md)。质量工程文档见 [`docs/quality/overview.md`](docs/quality/overview.md)。架构与 Provider 文档见 [`docs/`](docs/)。

**许可证：** [MIT](LICENSE) © Yadong (Adam) Zhang
