# CANNBot Chat Proxy

A loopback-only, dependency-free Chat Completions adapter for authorized CANNBot users. Bring your own access. No hosted service or shared keys.

把支持 **OpenAI Chat Completions** 的桌面客户端或同机 Agent 接到你本人获授权的 CANNBot 模型网关。不需要每次请求启动 CLI，不需要常驻 IDE。代理不负责申请权限，也不附带模型、账号、额度或公共服务器。

```text
客户端 ── 本机 Key ──▶ 127.0.0.1:8787/v1 ── HTTPS ──▶ CANNBot 网关
```

| 常见问题 | 这里的做法 |
|---|---|
| 不想把上游密钥填进每个客户端 | 客户端只用独立的本机 Key，代理负责上游认证和短期令牌刷新 |
| 模型目录能列出，实际却不能调用 | `--verify` 通过临时回环端口发送一次真实请求，验证非空回复 |
| 服务偶尔中断会影响主力模型 | 作为独立供应商手动选择，不改现有默认模型、备用链路或系统代理 |

> 非官方社区项目。只在账号、设备和数据均获授权的情况下使用。认证时会向 `cannbot.hicann.cn` 发送个人 VK、CLI 类型和一个网卡 MAC。对话、工具定义和工具结果会发往该网关。首次使用前请阅读 [安全说明](SECURITY.md)。

## 五分钟上手

准备 **Node.js 24**、能访问上游的网络，以及你本人有权使用的标准版 CANNBot Virtual Key（VK）。下载源码并解压，在包含 `package.json` 的目录打开终端。无第三方运行依赖，不需要 `npm install`。

```sh
node -v
npm test
npm start
```

按提示输入自己的 VK（不回显），不要把密钥粘贴进命令行。成功后终端显示 `Ready`、地址和随机生成的 **Local client key**。保持终端运行，`Ctrl+C` 停止。默认重启会换本机 Key。

如果本机已有本人授权的 OpenCode 配置，可以改用以下命令，无需手动粘贴 VK：

```sh
npm start -- --opencode
```

只有显式指定 `--opencode` 才会读取当前用户主目录下 `.local/share/opencode/auth.json` 的 `cannbot.key`。不会上传整个文件、修改登录信息或自动查找其他账号。该字段可能为空，不能仅凭「已登录」推断有效。退出账号、撤销授权或更换 VK 前先停止代理。

### 填写客户端

| 设置 | 值 |
|---|---|
| 类型 | OpenAI 兼容，选择 **Chat Completions** |
| Base URL | `http://127.0.0.1:8787/v1` |
| API Key | 终端显示的 **Local client key**，不是 VK、GitCode 令牌或其他厂商的 Key |
| 模型 | 从模型列表复制完整 ID，不额外加供应商前缀 |

先新建一个可手动选择的供应商，不要覆盖已有供应商。若客户端自动补 `/v1`，只填 `http://127.0.0.1:8787`。本机指运行代理的那台机器；不同容器或不同电脑的回环地址互不相通。

### 检查目录与真实推理

```sh
npm start -- --catalog
npm start -- --verify deepseek-v4.1-flash
```

两条命令分别执行后退出。示例模型若不在你的目录中，请替换为自己的模型 ID。已有 OpenCode 授权时可组合 `npm start -- --opencode --catalog` 或 `npm start -- --opencode --verify deepseek-v4.1-flash`。验证会消耗额度，只输出状态和匹配结果，不打印回复正文。`exact OK: false` 表示回复非空但没有精确匹配测试词。

## 功能与边界

| 路径 | 说明 |
|---|---|
| `GET /health` | 无需认证，仅检查本地进程，不代表上游可用 |
| `GET /v1/models` | 需要本机 Bearer Key；返回启动时拉取并过滤的目录 |
| `POST /v1/chat/completions` | 需要本机 Bearer Key；原样转发 JSON 请求体，透传普通和 SSE 响应 |

- `messages` 角色、`tools`、推理字段和 `usage` 取决于具体模型。代理只转发**工具调用请求**，不会执行工具。`usage` 不是账号余额。
- 令牌剩余时间不足一分钟时在下一次请求前刷新；上游返回 401 时刷新后最多重试一次。403 不重试。不会自动切换账号或模型。
- 仅 IPv4 回环，拒绝带 `Origin` 的请求；不提供浏览器跨域、Responses、Anthropic Messages、流量统计或公网访问。请求体限制 10 MiB。上游错误正文不会回传。
- 模型列表、模型别名和权限可能变化；目录不是授权保证。更改配置后重启。未针对多租户、高负载或长时间无人值守做压力测试。

## 配置

| 环境变量 | 用途 |
|---|---|
| `CANNBOT_PORT` | 监听端口，默认 `8787`，范围 1024–65535 |
| `CANNBOT_MODELS` | 可选，逗号分隔，取与网关目录的交集；空项或空交集拒绝启动 |
| `CANNBOT_VK` | 仅默认模式可从进程环境接收上游凭据，不建议写进 shell 历史 |
| `CANNBOT_LOCAL_KEY` | 固定本机 Key；使用独立强随机值，24–128 个英文数字或 `_.-`，不能与 VK 相同 |

非交互常驻运行必须提供固定本机 Key；`--service` 仅读取独立私密文件。Linux 部署、停用和回滚见 [用户服务指南](deploy/README.md)。代理不自动读取 `.env`，不修改客户端或操作系统配置。

## 常见故障

| 现象 | 先检查 |
|---|---|
| `Failed: credentials` | 授权来源、VK 类型、本机 Key 格式、服务凭据文件的属主与权限 |
| `Failed: authentication` | 网络、可信证书、账号和设备授权；不要关闭 TLS 校验 |
| `Failed: model catalog / allowlist` | 检查模型 ID、允许列表以及账号权限 |
| `address in use` | 调整 `CANNBOT_PORT`，不要终止未知进程 |
| 401 / 403 | 先确认本地 Key 正确、无 `Origin`，再确认上游授权；不是所有模型都开放 |
| 404 / 400 | 确认不是 `/v1/responses` 或 `/v1/v1`，请求须有目录中的 `model` 和 `messages` 数组 |

## 代码、验证与致谢

`start.mjs` 管理启动、凭据和刷新；`provider.mjs` 处理上游认证和目录；`router.mjs` 提供回环路由。`npm test` 运行 [离线测试](test/proxy.test.mjs)，不需要真实账户。发布前在 Windows + Node.js 24 验证了离线测试和 `--opencode --verify` 真实请求。Linux 服务文件是部署模板，不代表已验证所有发行版和账户组合。

由项目维护者与 AI 助手共同完成。维护者负责需求、方案选择与验收，AI 助手协助调研、实现、测试和文档。项目非 CANNBot 官方产品，不暗示服务方授权或背书。

以 [MIT](LICENSE) 分发，保留两个 MIT 上游的许可及声明：

- [mushroomfu/cannbot-cc-router](https://github.com/mushroomfu/cannbot-cc-router)（`2e765ff9a1af`）：回环路由改编，见 [路由许可](LICENSE-router.txt)。
- [fengz72/pi-cannbot](https://github.com/fengz72/pi-cannbot)（`3d698a64b9d5`）：认证与目录改编，见 [提供商许可](LICENSE-provider.txt)。
