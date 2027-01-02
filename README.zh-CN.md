# ODAP Gateway

[英文版](README.md)

> **ODAP：面向企业 AI 智能体的开放语义治理协议。**
>
> **任何智能体，任何数据平台，治理皆可验证。**

**参考预览版聚焦企业数据的受控只读访问。**

[ODAP Gateway](https://googlesql.com/gateway) 是受控数据访问的参考实现。智能体请求一个指标时，审核者需要确认三个问题：它采用了哪版定义？谁批准了请求？数据平台实际报告了什么？网关通过**语义发布**、**批准合同**和**证据凭证**把三者关联起来。

[受控读取公开草案](docs/governed-read/profile.zh-CN.md) · [了解 ODAP](https://googlesql.com/odap) · [复跑读取示例](examples/governed-read/paid-orders/README.md) · [离线验证](docs/EVIDENCE_VERIFIER.md) · [集成目录](integrations/README.md)

**预览版本 0.3.0-preview.1。** 该版本涵盖 BigQuery 工作流和在独立 Node.js 主机上运行的受限 PostgreSQL 连接器。预览不代表网关已经完成验收，也不表示已接入生产数据仓库。接口仍可能调整。[版本说明](docs/RELEASE_0_3_0_PREVIEW_1.md)列出了测试范围和限制。

[协议快照实测记录](https://github.com/open-data-agent-platform/odap-protocol/blob/2b22581d33a31486d138638053b46101421a2a36/COMPATIBILITY.zh-CN.md)：网关 `5972158` 的合成已付款订单演练通过自身核验，但协议 `0a94df1` 的 JSON 文件读取器不能直接解析未转换的多场景导出包，返回 `INVALID_MESSAGE`。本次未验证策略执行、反向交换或独立互操作。

![使用演示数据展示从自然语言到受控查询、执行前费用估算和审批的过程](assets/demo.gif)

图示使用演示数据，并非生产执行录像。

## 主要能力

- **拟写查询**：本地规则使用内置示例结构，不依赖通用模型，也不读取租户实时目录。
- **结构化指标预览**：仅针对当前租户内符合条件的语义发布编译。编译不等于数据仓库试运行、费用估算或执行授权。
- **治理对象管理**：通过经过身份验证的接口和审核界面管理三类对象。旧版批准或阻断记录不会签发合同，也不会派发作业。
- **结构校验**：[网关 0.1 结构定义](schemas/gateway-control-0.1.schema.json)可直接校验任一对象，或选择 `#/$defs/SemanticRelease`、`#/$defs/ApprovalContract`、`#/$defs/EvidenceReceipt`。结构有效不代表可执行、跨对象一致、签发者可信或符合协议。
- **证据与恢复**：本地适配器测试涵盖预算准入、交接、终态观察、结算和导出验证。仍需要独立集成与试点证据。[离线验证器](docs/EVIDENCE_VERIFIER.md)使用 Node.js 检查五类导出。仅用 Python 也可以核对[缺少发布时的拒绝](docs/EVIDENCE_VERIFIER.md#python-only-denial-check)和[辅助费用与延迟结算](docs/EVIDENCE_VERIFIER.md#python-only-auxiliary-cost-check)。
- **角色权限**：登录身份、当前管理员权限和租户成员资格分别保护相关入口。部署不会自动配置登录或授予管理员权限。

生产环境禁用原始 SQL 编辑器的试运行和旧版结构导入器，即使已配置服务账号也不例外。不得切换到演示模式绕过限制。演示估算不是实际账单或执行耗时。绑定语义发布的适配器另需授权、预算和运行配置。参见[部署边界](docs/WORKERS_DEPLOYMENT.md)和[网关文档](https://googlesql.com/gateway/docs)。

## 标准与评估

[ODAP 宣言](https://googlesql.com/odap/manifesto)提出五项要求：开放、语义化、受治理、可审计、成本可控。[条款映射](ODAP_CLAUSE_MAPPING.md)对照的是 2026 年 7 月的 v0.1.0 实现与[评分细则 v1.0](https://github.com/open-data-agent-platform/awesome-odap/blob/main/RUBRIC.md)。这是历史评估，不是当前预览版的认证。

## 技术栈

Next.js 应用路由、Cloudflare Workers 和 Functions、D1（SQLite）、BigQuery 接口、独立 Node.js 主机上的 PostgreSQL，以及 TypeScript。

## 无需云端凭据的复跑

按照[已付款订单示例](examples/governed-read/paid-orders/README.md)复跑一次使用合成数据的已批准读取，再检查筛选变化、授权过期、提交确认丢失、账单迟到和导出被修改时的处理。离线工具不需要网关服务器。

## 本地运行

以下命令包含创建数据库的步骤。只在获得授权的独立测试环境中操作，先确认目标账户和配置。

```bash
npm install
cp .dev.vars.example .dev.vars
cp wrangler.example.jsonc wrangler.jsonc
npx wrangler d1 create odap-gateway-db
npx wrangler d1 execute odap-gateway-db --file=db/schema.sql
npm run dev
```

需要已启用 BigQuery 接口的 Google Cloud 项目，以及登录所需的 OAuth 凭据。参见[认证设置](docs/AUTH_SETUP.md)。

## 当前状态

[集成目录](integrations/README.md)列出可运行的适配器、版本和验证边界。框架证据工具与查询执行分离，不会配置生产认证。

[数据库适配矩阵](docs/DATABASE_ADAPTERS.md)区分 BigQuery 适配器与[受控 PostgreSQL 主机](docs/POSTGRESQL_CONNECTOR.md)。后者仅支持基于已发布定义的单表计数和求和，具备租户行级安全、审批、签名委托、受限取消、持久化恢复和独立离线证据检查能力。持续集成使用合成数据在 15.20、16.16、17.12 和 18.7 版本上运行。它不支持任意 SQL，不是已部署的 Worker 查询端点，也不代表独立验收或生产试点。离线检查不会授予权限，也不能证实服务提供方的实时状态。

[离线 NVIDIA 导入适配器](docs/NVIDIA_IMPORT.md)为候选评审准备固定版本的 SQL 属性上下文和显式的本地指标映射。上游认证不会授予网关审批或执行权限；在线导入及独立集成仍未验证。

[本地命令行原型](docs/SEMANTIC_REGISTRY_PROTOTYPE.md)是面向可信操作员的独立实验。[租户控制服务](docs/TENANT_CONTROL_STORAGE.md)提供经过身份验证的存储与接口。两者都不代表 NVIDIA 集成或外部试点已完成。可运行预览、示例和测试数量不能替代正式评分、独立复核或验收。不支持部署回滚，历史回滚审计条目也不能证明实际部署。

## 贡献与质疑

[设计提案](https://github.com/open-data-agent-platform/awesome-odap/blob/main/docs/design-proposals.md)讨论人工审核的语义候选、可能的 NVIDIA Auto Ontology 适配器、身份委托、会话策略及成本审计证据。欢迎参与[第 8 号讨论](https://github.com/open-data-agent-platform/awesome-odap/issues/8)。这些可选方案不代表 v0.1.0 已实现相关能力，也不修改五项要求、评分细则或当前条款映射。

欢迎提交拉取请求。如发现评分条款映射错误，或实现未达到描述的水平，请[提交议题](https://github.com/open-data-agent-platform/odap-gateway/issues)。公开质疑流程同样适用于参考实现。

## 许可

网关采用 [Apache-2.0](LICENSE)。[协议草案](https://github.com/open-data-agent-platform/odap-protocol/blob/main/README.zh-CN.md)单独规定[材料许可范围](https://github.com/open-data-agent-platform/odap-protocol/blob/main/LICENSE-SPEC)。[生态名录](https://github.com/open-data-agent-platform/awesome-odap/blob/main/README.zh-CN.md)独立维护。
