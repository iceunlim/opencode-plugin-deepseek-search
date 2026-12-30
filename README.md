# opencode-plugin-deepseek-search

OpenCode V2 社区插件：把内置 `websearch` 工具路由到 DeepSeek 官方 Search API，并默认选择 `deepseek` 作为搜索提供方。只包含搜索能力，不包含额外的 Fetch 工具。

- npm：https://www.npmjs.com/package/opencode-plugin-deepseek-search
- 源码：https://github.com/iceunlim/opencode-plugin-deepseek-search

## 功能

- 通过 `ctx.websearch.transform` 注册提供方 `deepseek`，并设为默认。
- 调用 `POST https://api.deepseek.com/v1/tools/search`，按 DeepSeek 计费规则每个成功请求 $0.75 / 1000 次（约 ¥0.005/次），失败、空结果和超时不计费。
- 默认返回 8 条结果（范围 1-50）；`needContent` 关闭时优先使用 `summary`，没有时回退 `snippet`；开启后优先 `content`。每条文本按 Unicode 码点截断到 `maxContentChars`（范围 200-50000，默认 4000）。
- 单次 HTTP 请求默认 15 秒超时（可配 100ms-120000ms）；对 408、429、5xx、超时和网络层错误默认最多重试 1 次（可配 0-3 次），429 会遵循 `Retry-After`（上限 5 秒）。4xx 业务错误和取消调用不重试。
- 错误信息会截断并移除其中回显的 API Key。

## 安装

### 从 npm 安装（推荐）

前置条件：OpenCode V2（当前在 v2.7.0 验证）。

```sh
opencode plugin add opencode-plugin-deepseek-search
```

该命令会安装插件并把包名加入全局 `~/.config/opencode/opencode.json` 的 `plugins`。也可以手动加入：

```jsonc
{
  "plugins": ["opencode-plugin-deepseek-search"]
}
```

常用管理命令：

```sh
opencode plugin list
opencode plugin check opencode-plugin-deepseek-search
opencode plugin update opencode-plugin-deepseek-search
opencode plugin remove opencode-plugin-deepseek-search
```

### 本地开发

```sh
git clone https://github.com/iceunlim/opencode-plugin-deepseek-search.git
cd opencode-plugin-deepseek-search
bun test
```

需要让本机 OpenCode 直接加载源码时，把插件目录放到全局配置目录的 `~/.config/opencode/plugins/` 下，OpenCode 会自动发现其中的 `index.ts`，无需在 `opencode.json` 中再次添加路径。**本地目录与 npm 包不要同时启用**：如果 `opencode.json` 的 `plugins` 已包含 `opencode-plugin-deepseek-search`，就不要再保留本地插件目录，否则同一提供方会被加载两次。

## 配置搜索提供方

在全局 `~/.config/opencode/opencode.json` 中确保：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "websearch": {
    "provider": "deepseek"
  }
}
```

## API Key 设置

推荐使用 OpenCode 官方凭据存储，一次设置后 CLI 和 Desktop 共用：

```sh
opencode auth login deepseek --method key
```

或在 TUI 中执行 `/connect`，选择 DeepSeek 并输入 API Key。输入过程隐藏；凭据存入 OpenCode 的账号库（V2 为 `~/.local/share/opencode/opencode.db`），不会进入配置文件明文，也不要手工编辑数据库。

Key 解析顺序：

1. 插件配置项 `options.apiKey`（仅建议本机调试使用，不要提交真实 Key）；
2. 环境变量 `DEEPSEEK_API_KEY`（需要 OpenCode 服务进程能读到，设置后重启服务）；
3. OpenCode 中已连接的 DeepSeek 凭据，即上面的 `auth login` / `/connect`。

可用 `opencode auth list` 确认 DeepSeek 已显示为 `stored`。

## 可选配置

需要覆盖默认值时，可在全局 `opencode.json` 的 `plugins` 中以包名（或本地目录）加 `options` 的方式声明：

```jsonc
{
  "plugins": [
    {
      "package": "opencode-plugin-deepseek-search",
      "options": {
        "count": 8,
        "needContent": false,
        "maxContentChars": 4000,
        "timeoutMs": 15000,
        "maxRetries": 1
      }
    }
  ]
}
```

`baseUrl` 可用于代理或测试。配置项中的 `apiKey` 会明文保存，不建议日常使用。

## 文件

- `index.ts`：OpenCode 插件入口，注册 `deepseek` 搜索提供方。
- `deepseek.ts`：请求、校验、结果映射和 Key 解析，不依赖 OpenCode 运行时。
- `deepseek.test.ts`：`bun test` 单元测试，使用假的 `fetch` 验证请求契约、重试、超时、取消和错误处理；不随 npm 包发布，保留在仓库中。

## 验证

检查插件已被 OpenCode 识别：

```sh
opencode plugin list
opencode plugin check opencode-plugin-deepseek-search
```

开发时运行单元测试：

```sh
bun test
```

测试使用本地假响应，不访问真实 DeepSeek API，也不消耗余额。安装后也可以直接在 OpenCode 里让模型搜索一次，确认日志和结果正常。

## 计费与隐私

- 搜索请求会把你输入的查询发给 DeepSeek 官方 Search API，请勿在查询中放入敏感信息。
- 每次成功的 Search 请求由 DeepSeek 按 $0.75 / 1000 次从你的 DeepSeek 开放平台余额扣费，与 OpenCode Go 订阅无关。
- 插件不在本地保存查询内容或搜索结果。

## 许可

[MIT](./LICENSE)。接口设计参考了社区项目 `ivan1911/opencode-deepseek-search`，代码为独立实现。
