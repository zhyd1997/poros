# Poros

**面向 AI Agent 的开源职位搜索引擎。**

[English](README.md) | [简体中文](README.zh-CN.md)

Poros（πόρος —— 古希腊语，意为*通道*、*资源*或*出路*）是一个与具体 Agent 平台无关的多 Provider 职位搜索引擎，同时提供 [Model Context Protocol](https://modelcontextprotocol.io/)（MCP）服务。Agent 可以通过统一的结构化接口发现、过滤、去重并排序职位，而无需拿到上游 API Key。

本地搜索不依赖数据库、Web 服务或 LLM Key。Cloudflare Workers 仅用于可选的远程 MCP 与凭证隔离。

[![M8ven Score](https://m8ven.ai/badge/mcp/zhyd1997-poros-hzcg9u?variant=verified)](https://m8ven.ai/mcp/zhyd1997-poros-hzcg9u?s=readme)
[![Quality & Security](https://github.com/zhyd1997/poros/actions/workflows/quality.yml/badge.svg)](https://github.com/zhyd1997/poros/actions/workflows/quality.yml)
[![CodeQL](https://github.com/zhyd1997/poros/actions/workflows/codeql.yml/badge.svg)](https://github.com/zhyd1997/poros/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.5.7-informational.svg)](package.json)
[![MCP](https://img.shields.io/badge/MCP-stdio%20%7C%20Streamable%20HTTP-black.svg)](docs/agents/README.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-5%2B-3178C6.svg)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020.svg)](docs/gateway/architecture.md)

> M8ven 徽章表示该 MCP 服务的第三方独立信任评分，**并不**代表 MCP 规范维护方或任何 AI 平台的官方认证。

Poros **不保证**每条返回结果仍在招、足够新或完全准确。上游数据可能过期、残缺或互相冲突。

## 核心能力

- 多 Provider 搜索，共用一套请求 Schema
- 跨来源去重，并保留证据感知合并
- 硬过滤与软排序偏好，显式保留不确定性（`confirmed` / `inferred` / `unknown` / `conflicting`）
- 请求预算、截止时间、重试、取消与部分结果
- MCP 工具，以及 `compact` / `standard` / `full` 响应投影
- 可选 Trusted Provider Gateway，隔离上游凭证
- 可移植 Agent Skill：[`skills/poros/SKILL.md`](skills/poros/SKILL.md)

详情见[搜索指南](docs/search.md)与[架构](docs/architecture.md)。运维文档目前为英文。

## 项目架构

Poros 在 CLI、本地 stdio MCP 与远程 Streamable HTTP MCP 之间共用同一套与运行时无关的搜索引擎。本地执行不依赖数据库、Web 服务或 LLM。Direct 模式在调用方进程内运行 Provider 适配器；可选的 Trusted Provider Gateway 用于托管执行时隔离上游凭证。

![Poros 架构概览：CLI、本地 MCP 与远程 MCP 共用搜索引擎，再通过 Direct 执行或 Trusted Provider Gateway 访问 Provider 适配器](docs/images/architecture.jpg)

<details>
<summary>详细架构图</summary>

下图描述各宿主内的运行时调用路径。共享库在调用方进程内执行，并非独立部署的网络服务。Core 通过宿主注册的 `SearchProvider` 契约调用适配器，并不直接导入具体 Provider 包。本地与托管适配器是 `@workspace/providers` 的不同运行时实例。Cloudflare Service Binding 不会绕过 Gateway 的认证、授权、限流或配额。

```mermaid
flowchart TD
    CLI["CLI"]
    LOCAL["本地 MCP stdio"]
    REMOTE["远程 MCP HTTP"]
    LOCAL --> MCP["共享 MCP Server"]
    REMOTE --> MCP
    CLI --> RUNTIME["共享 Agent Runtime"]
    MCP --> RUNTIME
    RUNTIME --> CORE["Core 搜索引擎"]
    CORE -->|"Direct"| LOCAL_ADAPTERS["本地 Provider 适配器"]
    CORE -->|"Gateway"| CLIENT["Gateway Client"]
    CORE -->|"Fixture"| MOCK["Mock Provider"]
    CLIENT --> GW["Trusted Provider Gateway"]
    GW --> HOSTED_ADAPTERS["托管 Provider 适配器"]
    GW --- SECURITY["认证、限流、配额、密钥"]
    LOCAL_ADAPTERS --> API["上游 Provider API"]
    HOSTED_ADAPTERS --> API
```

各宿主可用的执行模式见[执行模式](#执行模式)。工程细节见[架构](docs/architecture.md)与 [Gateway 架构](docs/gateway/architecture.md)。

</details>

### Monorepo 结构

Poros 是由 Turborepo 管理的 pnpm workspace。

| 目录 | 职责 |
| --- | --- |
| [`apps/cli`](apps/cli) | CLI 入口 |
| [`apps/mcp-local`](apps/mcp-local) | 本地 stdio MCP 传输 |
| [`apps/mcp-worker`](apps/mcp-worker) | 远程 Streamable HTTP MCP 传输与认证 |
| [`apps/gateway`](apps/gateway) | Trusted Provider Gateway |
| [`apps/web`](apps/web) | Poros 网站与落地页；不在搜索路径上 |
| [`packages/core`](packages/core) | 搜索引擎与领域契约 |
| [`packages/agent-runtime`](packages/agent-runtime) | 共享运行时组装、宿主边界与执行原语 |
| [`packages/mcp-server`](packages/mcp-server) | 与传输无关的 MCP 工具与响应封装 |
| [`packages/providers`](packages/providers) | 上游 Provider 适配器 |
| [`packages/gateway-client`](packages/gateway-client) | Gateway 传输与基于 executor 的 Provider |
| [`packages/gateway-contracts`](packages/gateway-contracts) | 共享 Gateway 协议 Schema |
| [`packages/llm`](packages/llm) | 可选查询扩展 |
| [`packages/logger`](packages/logger) | Gateway 与远程 MCP Worker 使用的结构化日志原语 |
| [`packages/db`](packages/db) | 支撑网站 workspace 的数据库基础设施 |
| [`packages/ui`](packages/ui) | 共享 UI 组件 |
| [`packages/typescript-config`](packages/typescript-config) | 整个 monorepo 共用的编译器配置 |
| [`skills/poros`](skills/poros) | 可移植 Agent Skill |
| [`docs`](docs) | 技术文档 |

网站与数据库包不是 CLI 或独立 MCP 搜索的必需依赖。`@workspace/typescript-config` 是整个 monorepo 在构建期使用的编译器配置，并非运行时搜索服务。`@workspace/logger` 是横切的 Worker 基础设施，并非搜索流水线中的顺序阶段。运维日志不是权威计费账本。

### 执行模式

| 执行模式 | CLI | 本地 MCP | 远程 MCP |
| --- | --- | --- | --- |
| `direct` | 默认 | 支持 | 不支持 |
| `gateway` | 支持 | 默认 | 唯一支持的模式 |
| `fixture` | 不支持 | 支持 | 不支持 |

- **`direct`**：Provider 适配器在本地进程中执行；需要凭证的 Provider 使用本地可用凭证。Greenhouse 公开 Board 与 Mock 等 Provider 不需要 API Key。
- **`gateway`**：Provider 操作在 Trusted Provider Gateway 内执行。搜索编排仍留在调用方宿主。Gateway 模式不会回退到本地 Provider 凭证。
- **`fixture`**：面向受支持 MCP 开发与测试场景的离线确定性 Mock Provider 执行。

`mock` 是一个 Provider。`fixture` 是一种执行模式。CLI 的离线 Mock 示例在默认 `direct` 模式下使用 `--providers mock`。CLI 配置解析器禁用 `fixture`。生产 Gateway 主体禁用 Mock Provider。

这些模式不同于搜索配置档（`quick`、`standard`、`deep`）、MCP 认证方式（Bearer、OAuth、混合）、MCP 传输（stdio 与 Streamable HTTP），以及响应投影（`compact`、`standard`、`full`）。

可选 LLM 查询扩展仅在宿主显式配置后启用。Gateway 路径上的扩展还须通过 Gateway 授权与策略。普通职位搜索不需要 LLM API Key。

配置见 [docs/configuration.md](docs/configuration.md)。部署见 [docs/deployment.md](docs/deployment.md)。CLI 参数见 [docs/cli.md](docs/cli.md)。

## 快速开始

**运行要求：** Node.js `>=22.21.1`，pnpm `12.26.0`（见根目录 [`package.json`](package.json)）。

```sh
git clone https://github.com/zhyd1997/poros.git
cd poros
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
```

### 离线 Mock 搜索（无需 API Key）

```sh
pnpm poros search "Frontend" --providers mock --format json
```

Mock Provider 返回合成职位，便于在不消耗额度的情况下查看 Schema 与 CLI 输出。

### 真实 Provider 搜索（占位凭证）

```sh
export EXA_API_KEY="your-exa-api-key"
pnpm poros search "TypeScript Engineer" --providers exa --remote --limit 10 --format json
```

这次调用可能消耗 Exa 额度。其他 Provider 需要各自的 Key，见 [providers](docs/providers.md)。

Gateway 模式可避免把上游 Key 放进 CLI 环境：

```sh
export POROS_EXECUTION_MODE=gateway
export POROS_GATEWAY_URL="https://gateway.example.com"
export POROS_GATEWAY_TOKEN="pgw_your_scoped_token"
pnpm poros search "Frontend Engineer" --providers exa,jobspipe --format json
```

### 本地 MCP 服务

```sh
pnpm --filter poros-mcp... build
POROS_EXECUTION_MODE=fixture pnpm poros-mcp
```

Stdio MCP 默认使用 Gateway 模式。离线探索用 `fixture`；本地已有上游 Key 时可用 `direct`。切勿把凭证放入工具参数。

CLI 参数见 [docs/cli.md](docs/cli.md)。搜索流程见 [docs/search.md](docs/search.md)。

## 支持的 Provider

注册表：[`packages/providers/src/catalog.ts`](packages/providers/src/catalog.ts)。下列适配器均已实现，并通过离线契约验证。在线检查需显式启用。

| Provider | 凭证 |
| --- | --- |
| Exa | `EXA_API_KEY` |
| Firecrawl | `FIRECRAWL_API_KEY` |
| SerpApi | `SERPAPI_API_KEY` 或 `SERPAPI_KEY` |
| Headcount Labs | `HEADCOUNTLABS_API_KEY` |
| Jobo | `JOBO_API_KEY` |
| JobPostings | `JOBPOSTINGS_API_KEY` |
| JobsPipe | `JOBSPIPE_API_KEY` 或 `sandbox: true` |
| TheirStack | `THEIRSTACK_API_KEY` |
| Greenhouse | 公开 Board；需配置 `options.boards` |
| Mock | 无；生产 Gateway 主体中禁用 |

HiringCafe **未实现**。能力矩阵见 [docs/providers.md](docs/providers.md)。JobsPipe 约束与可选 Exa 后续请求见 [docs/search-quality.md](docs/search-quality.md)。两项 Exa 后续能力默认关闭，开启后可能产生额外费用。

## MCP 集成

| 传输 | 包 | 典型场景 |
| --- | --- | --- |
| 本地 stdio | `apps/mcp-local`（`pnpm poros-mcp`） | IDE Agent 与本地沙箱 |
| 远程 Streamable HTTP | `apps/mcp-worker` | 托管 Agent。默认 Bearer；启用后可用 OAuth 或混合模式 |

共享工具位于 `@workspace/mcp-server`。若客户端仍启动 `apps/mcp/bin/poros-mcp`，请改为 `apps/mcp-local/bin/poros-mcp`。

| 工具 | 用途 |
| --- | --- |
| `poros_get_capabilities` | 过滤能力、执行边界、投影、配置档与认证要求 |
| `poros_list_providers` | 已授权且可用的 Provider；Gateway 模式包含 `principalId` |
| `poros_validate_request` | 在消耗额度前校验请求 |
| `poros_search` | 执行有界的多 Provider 搜索 |

建议顺序：能力 → Provider → 校验 → 搜索。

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

上面的 JSON 是 Bearer 路径。ChatGPT 使用 OAuth：填写以 `/mcp` 结尾的 HTTPS 地址并允许动态客户端注册。Gateway 主体 Token 只在 Poros 同意页输入。

| 方式 | 适用情况 |
| --- | --- |
| Bearer | 客户端能设置静态 `Authorization` 头。这是默认方式 |
| OAuth 2.1 | 客户端自行注册并能打开浏览器。ChatGPT 走这条路径 |
| 混合 | 同一个 MCP 地址必须同时接受两种凭证。旧 Token 必须以 SHA-256 摘要列入名单 |

客户端兼容性证据见 [docs/agents/README.md](docs/agents/README.md)。远程接入见 [docs/agents/remote-mcp.md](docs/agents/remote-mcp.md)。OAuth 见 [docs/oauth.md](docs/oauth.md)。

## 自托管

Poros 采用 MIT 许可，可自行部署：

1. 本地 CLI 与 stdio MCP
2. 运行在 Cloudflare Workers 上的 Trusted Provider Gateway
3. 位于 Gateway 之前的远程 MCP Worker

从 [docs/deployment.md](docs/deployment.md) 开始。资源开通与主体配置见 [docs/gateway/operations.md](docs/gateway/operations.md)。配置项见 [docs/configuration.md](docs/configuration.md)。

本仓库**不**宣传已上线的托管商业 Poros 服务。

## 文档

按任务浏览：[docs/README.md](docs/README.md)。

- 搜索：[docs/search.md](docs/search.md)
- 部署与升级：[docs/deployment.md](docs/deployment.md)
- 架构与安全：[docs/architecture.md](docs/architecture.md)、[docs/security.md](docs/security.md)
- 故障排查：[docs/troubleshooting.md](docs/troubleshooting.md)
- 发布记录：[CHANGELOG.md](CHANGELOG.md)

## 贡献与许可证

欢迎通过 [GitHub Issues](https://github.com/zhyd1997/poros/issues)、[Pull Requests](https://github.com/zhyd1997/poros/pulls) 与 [Discussions](https://github.com/zhyd1997/poros/discussions) 参与贡献。

```sh
pnpm install --frozen-lockfile
pnpm --filter poros-cli... build
pnpm test
pnpm lint
pnpm typecheck
```

贡献约定见 [AGENTS.md](AGENTS.md)。CI 见 [docs/ci.md](docs/ci.md)。质量工程见 [docs/quality/overview.md](docs/quality/overview.md)。

**许可证：** [MIT](LICENSE) © Yadong (Adam) Zhang
