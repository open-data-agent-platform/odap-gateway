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

## 回归

仅使用已知的合成正向轮次。下列命令在临时副本上检查正常与错误输入，不覆盖原回件。

```sh
node examples/governed-read/protocol-files/check.mjs exercise/a-to-b exercise/a-to-b.control.json protocol/schemas/read-trace.schema.json a-to-b RUN BATCH CONTROL_SHA256
```
