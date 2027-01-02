# 网关维护方的协议文件读取器

[英文版](README.md) · [固定版本的协议演练](https://github.com/open-data-agent-platform/odap-protocol/blob/868c7bd6086005c3e21dc03e9803312924dbfa89/conformance/exchange/README.zh-CN.md)

本离线示例只读核心协议第一稿、受控读取和文件绑定首稿的八个合成案例。它与网关原生证据验证器分开，不是格式转换器，也不接入生产。它不会运行查询、核实签发者、批准披露或证明任务和交付结果。

## 生成一个方向的回件

使用 Node.js 24.22.1 和网关锁文件。从网关根目录运行，按实际位置替换协议副本 `protocol` 和协调器新建的轮次目录 `exercise`。须使用固定版本的原始字节，结构定义文件保留 LF 换行。只使用可信且静止的本地目录。从独立渠道取得轮次 `RUN` 及 **a-to-b** 的 `batch` 和 `controlSha256`，不要从收件自行生成预期摘要。

```sh
npm ci --include=dev --ignore-scripts
node examples/governed-read/protocol-files/receive.mjs exercise/a-to-b exercise/a-to-b.control.json protocol/schemas/read-trace.schema.json a-to-b RUN BATCH CONTROL_SHA256 exercise/a-to-b.reply.json
```

程序先核对方向、控制文件、结构定义、清单和全部原件，再解析轨迹。控制范围只适用于演练。仅当同向的 F1 已接受且原件完全相同时才检查 F8。输出文件必须在输入目录旁新建，只写判断，不复制轨迹。退出 0 表示写出八行，**包含预期拒绝**；1 表示回件不完整（省略 F8）；2 表示拒绝输入或写出失败。失败后不要使用残留文件。摘要不能证明发送者身份。

将 `replySha256` 另交协调器。本地对照时由协议参考读取器使用 **b-to-a** 自己的摘要回件，按上方说明依次比较两份结果，既要逐一核对预期，也要检查两端差异。即使全部一致也只是维护方实测，不是外部互通结论。

## 导出一次原生计数领取记录

这是单独的网关控制库测试。按上文安装依赖，在网关根目录指定一个**不存在**的本地输出目录：

```sh
ODAP_COUNT_CAPTURE=count-run npm test -- --dir tests tests/protocol-count-export.test.ts --reporter=verbose --silent=false
```

不设置变量时不导出。将打印的 SHA-256 与 `count-run/count.json` 分开保管，保留文件原始字节。每次运行会产生新的审批编号和时间戳，跨轮应比较判断结果而非摘要。已有目录会被拒绝，运行失败请勿使用残留文件。

测试用一次性 SQLite 控制库和合成智能体，在准备和领取之间撤销一份委托，另行申请并只领取一次。只有后者有原生读取导出。测试核查数据源负责人权限，并验证更换租户、请求或意图时拒绝同一份文件。这里统计的是 2026 年 11 月活跃卡行数，并非已支付订单。待确认回执只记录领取，不证明执行或交付。测试不连接 PostgreSQL 服务。原件不是协议轨迹，也不证明签发者身份或零查询。

另存的 `refusal.json` 是测试观测，不是原生回执。请另行保管打印的 `refusalSha256`。文件只摘取撤权前、领取被拒后、另一笔请求领取成功后三次查阅的指定字段。撤销对象是委托，并非主体本身。共享池已用次数从 0 到 0 再到 1，原请求始终没有执行意图、领取时间或回执。领取接口只返回拒绝，不提供具体原因。文件绑定本轮另一笔请求的 `count.json` 原始字节。不得混用轮次，也不能由此推断协议事件、后端零查询或费用为零。

## 回归

仅使用已知的合成正向轮次。下列命令在临时副本上检查正常与错误输入，不覆盖原回件。

```sh
node examples/governed-read/protocol-files/check.mjs exercise/a-to-b exercise/a-to-b.control.json protocol/schemas/read-trace.schema.json a-to-b RUN BATCH CONTROL_SHA256
```
