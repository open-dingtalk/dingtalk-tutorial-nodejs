# Node.js：扫码创建／连接钉钉应用

独立参考实现，不是已发布 SDK。使用 Node.js 18+ 原生 fetch，不依赖阿里云 OpenAPI SDK、Channel、Stream 或其他运行时包。

## 安全地先运行

在本目录执行：

```sh
npm test
node example.mjs --mock
node example.mjs --mock --robot-name 灵跃
node example.mjs --mock --robot-name 灵跃 --welcome-message 你好
```

`--mock` 完全离线，使用明显标注的虚构验证链接与模拟凭据；不会创建真实应用。无参数运行只显示帮助。

真实接入请先阅读随附的 `CONTRACT.md` 和下方说明，然后自行执行：

```sh
node example.mjs --run
```

这会调用生产环境 init／begin／poll。扫码确认可能创建或连接应用、发布版本并发送欢迎语。示例只展示验证链接、状态和完成提示，不保存或输出 App Secret，也不连接机器人。**生产使用前必须在代码中接入你自己的安全凭据存储**，否则示例结束后不能取回本地结果。不要反复运行示例来“找回”先前创建的应用。

## 运行环境与安装

- 要求 **Node.js 18+**，使用原生 `fetch` 和 ES modules；无第三方运行时依赖。
- 将本目录复制到工程中，或直接在本目录运行示例；按实际路径导入 `./src/register-app.js`。
- `src/register-app.d.ts` 提供 TypeScript 类型声明。
- Channel SDK 是另一组件，版本与安装方式以其公开仓库 README 为准，不要把注册示例的最低版本要求与 Channel SDK 混用。

## 方法

```js
import { registerApp } from './src/register-app.js';

const controller = new AbortController();
const credentials = await registerApp({
  source: 'OPEN_CLAW',              // 可选来源，行为以平台配置为准
  mode: 'STREAM',                    // 默认 STREAM
  robotName: '灵跃',                  // 可选：授权页预填的机器人名称
  welcomeMessage: '你好，我是你的助手',  // 可选：新机器人发给创建人的打招呼文案
  signal: controller.signal,
  timeoutMs: 10 * 60 * 1000,         // 示例本地预算 10 分钟，非平台 TTL
  requestTimeoutMs: 15_000,
  onQRCodeReady(info) {
    showVerificationLink(info.url, info.expiresAt);
  },
  onStatusChange(info) {
    showStatus(info.status);
  },
});
// credentials.clientId / credentials.clientSecret 交给宿主安全处理。
// credentials.robotName 是服务端返回的生效机器人名称，可直接展示。
```

`showVerificationLink`、`showStatus` 是宿主提供的示意函数，不属于本示例。类型声明在 `src/register-app.d.ts`。

HTTPS 模式必须同时提供 `mode: 'HTTPS'` 和 `outgoingUrl: 'https://your-domain.example/callback'`。STREAM 禁止传 outgoingUrl，避免服务端静默忽略。SDK 不会主动访问回调地址，也不会启动 HTTP 服务。

### 机器人名称

名称分两处，含义不同：

| 位置 | 字段 | 含义 |
| --- | --- | --- |
| 入参 | `robotName` | 授权页上**预填**的机器人名称，用户可以在页面上修改 |
| 返回值 | `credentials.robotName` | 服务端在 SUCCESS 时返回的**已发布生效名称** |

- `robotName` 可选。去掉首尾空白后为空则不发送；按 UTF-16 码元计数超过 64 会在发请求前报 `INVALID_OPTIONS`（emoji 计 2）。
- 发送时写入 begin 请求体的 `settings`，值是 JSON **字符串**而不是嵌套对象：`"settings": "{\"defaultRobotName\":\"灵跃\"}"`。
- `credentials.robotName` 可选：服务端未返回、返回 null 或空白时不设置该属性。非 SUCCESS 状态不会返回名称。
- 不要用预填的 `robotName` 或 `robotCode` 推导生效名称，两者可能不一致；展示时以 `credentials.robotName` 为准，缺失时显示你自己的默认文案。

用户可以在开发者后台给机器人改名。会话有效期内（begin 返回的 `expires_in`，目前 2 小时），用 `deviceCode` 再 poll 一次就能拿到**当前**名称：

```js
import { fetchRobotName } from './src/register-app.js';

// 一次只读 poll；用户改名后再次调用即可。返回 undefined 表示服务端没有返回名称。
const currentName = await fetchRobotName(credentials.deviceCode, { signal: controller.signal });
```

`fetchRobotName` 只发一个 poll，不重试，响应里其他内容（包括服务端对已完成会话可能再次返回的凭据）一律丢弃，只返回名称。会话过期后服务端会返回 FAIL 或 EXPIRED，两者都映射为 `SESSION_EXPIRED`；取消、超时和传输错误的语义与注册流程一致。`--run` 示例不会自动发起这次额外请求。

`credentials.deviceCode` 是会话敏感信息：有效期内用它 poll 会再次拿到凭据，所以和 `clientSecret` 一样对待——`JSON.stringify` 与 inspect 默认脱敏，但不要显式打印、展开或提交。

### 自定义欢迎语

应用创建／连接并发布后，新机器人会在单聊里给创建人发一条打招呼文案。

- 不传 `welcomeMessage`：平台使用为你的来源预配置的文案，没有则用默认模板（Agent 名自动替换）。
- 传 `welcomeMessage`：使用你的文案。去掉首尾空白后为空视为未传；按 Unicode 码点计数必须少于 500（最多 499，emoji 算 1 个），超出会在发请求前报 `INVALID_OPTIONS`。
- 它是 begin 的**顶层**字段 `welcome_message`，和承载预填名称的 `settings` 互不影响，可以只传其中一个。
- 是否发送不开放配置。服务端按弱依赖处理：文案发送失败只记日志，不影响注册结果；文案被服务端拒绝（例如超长）则 begin 直接返回业务错误，注册不会继续。

### 权限补充引导

已有企业内部应用需要补齐平台默认权限时，可以生成引导链接，交给当前用户在其私有页面打开：

```js
import { buildScopeGrantLink } from './src/register-app.js';

const url = buildScopeGrantLink(credentials.clientId, 'OPEN_CLAW');
```

`clientId` 为应用 AppKey，`source` 可选；两者会正确进行 URL 编码。链接不包含 scope 清单、密钥或注册会话，**打开链接不等于已授权**，本函数也不发起请求。页面会按平台默认权限集、已授权项和在途项实时计算缺项，免审项直接开通，需审项进入既有审批流程。仅支持企业内部应用，操作者须登录应用所属组织，并具备应用管理员、所有者或协作者身份。

注册时可提供 `onScopeGrantReady`，在完整 SUCCESS 后接收 `{ clientId, source, url }` 并交给宿主展示；空白来源不触发该回调。回调不是“权限已补齐”的通知，也不能替代用户确认。已有应用无需重新注册，直接调用 `buildScopeGrantLink` 即可。

调用业务接口遇到老 OAPI `errcode=60011` 或新 API 的 `Forbidden.AccessDenied.AccessTokenPermissionDenied`（HTTP 403）时，可保留原始错误并附带该引导链接，不要吞掉原错误或重新创建应用。

### 回调与返回值

- `onQRCodeReady` 必填，只调用一次，接收服务端原样链接、userCode、保守剩余秒数 expiresIn，以及用于展示的 Unix 毫秒 expiresAt。时间取本地总预算与设备 TTL 中更早的截止时间，是有效本地验证窗口，不是服务端链接到期时间的权威承诺。
- `onStatusChange` 可选，仅状态变化时通知，状态含 WAITING、SCANNED、CREATING、SELECTING、PUBLISHING、APPROVING、SUCCESS、FAIL、EXPIRED。
- 回调必须同步、短时；async／generator 函数会被提前拒绝，普通函数若返回 Promise 也会使流程退出。同步阻塞回调不能被事件循环强行中断；回调结束后重新检查预算与取消。
- 返回 clientId、clientSecret、mode、deviceCode，以及实际存在的 agentId、robotCode、unifiedAppId、robotName、userId、corpId。ID 与名称保持字符串，不把一个字段猜作另一个。
- `userId` 是完成授权操作的用户 staffId，`corpId` 是应用所属组织标识；服务端未返回时不设置，不从 deviceCode 或其他字段推导。可用于定位权限补充操作者和目标组织，不能替代权限页的操作者身份校验。
- 当前已核实的运行期回调范围：机器人消息 `/v1.0/im/bot/messages/get`、卡片交互 `/v1.0/card/instances/callback`。它们由 Channel SDK 在建立连接和处理卡片动作时订阅，不是注册时自动配置的完整事件模板；不要据此宣称默认支持 reaction、机器人入退群或文档评论事件。
- JSON.stringify 和 Node inspect 默认隐藏 clientSecret 与 deviceCode；这不是访问控制。对象展开、解构或显式读取仍可获得真实值，禁止将其写入日志／提交仓库。

## 流程与错误

- 首次 poll 前等待服务端 interval，之后请求和等待串行执行。
- 总超时默认两小时，单请求默认 15 秒。实际预算不会超过 begin 返回的有效期，内部使用单调时钟；网页审核可能仍在继续。
- AbortSignal 可中断 HTTP、间隔等待与本地流程。Ctrl+C 取消示例，但不会撤销服务端创建／发布／审核。
- **首版不自动重试任何请求**。init／begin 响应丢失时结果不确定，不重放 nonce、不自动重新注册；poll 传输失败也会停止，不回到 init。
- 错误统一为 `RegistrationError`，包含安全的 code/stage 和可选数值 httpStatus/serverCode，不保留原始请求响应、errmsg、fail_reason 或底层异常 cause。
- 返回 SUCCESS 仅表示注册流程成功，不保证全部权限、卡片、机器人连接或业务能力已经可用。
- begin 的其他可选配置（如权限增量等尚未开放的字段）本示例不发送，留给你按接口文档自行扩展。

测试注入参数 `registerApp(options, dependencies)` 仅供可信离线 transport／clock／wait 使用；替换 transport 会把会话数据交给该实现，不要加载不可信 transport。生产地址固定，默认不跟随 HTTP 重定向，响应体上限 1 MiB。

## 验证范围

- **离线**：自动化测试与 `--mock` 全部通过，不访问真实接口。
- **线上冒烟（2026-11-27，未扫码）**：直接调用本实现，用真实网络走通了 init、带机器人名称与欢迎语的 begin、首次 poll 返回 `WAITING`，随后取消；没有创建应用，也没有发送欢迎语。线上返回的验证链接为 HTTPS，域名 `open-dev.dingtalk.com`，带预填的 `robotName` 参数。
- **真实注册（2026-11-27，Node.js 实现，连接已有应用）**：用户扫码并选择连接一个已有应用后，状态依次为 `WAITING → SCANNED → SUCCESS`；`SUCCESS` 响应里的凭据、`mode`、各项 ID 和 `robot_name` 被正确解析，`robot_name` 是该已有机器人的生效名称而不是预填名称；注册后用 device code 查询当前名称，返回的也是这个名称。其余三种语言没有各自再做真实注册。
- **未实测**：新建应用这条路径（`CREATING`、`PUBLISHING` 等状态，以及预填名称成为新机器人的名称）、`welcome_message` 的实际发送效果、device code 过期后的真实表现、HTTPS 模式的 begin，以及请求在途时被中断的取消。

行为契约见随附的 `CONTRACT.md`。
