import { Plugin } from "@opencode/plugin"

import {
  clampContentChars,
  clampCount,
  clampRetries,
  clampTimeout,
  normalizeQuery,
  resolveApiKey,
  searchDeepSeek,
  type CredentialContext,
} from "./deepseek.ts"

/**
 * DeepSeek Search 的 OpenCode V2 插件入口。
 * 把内置 websearch 工具路由到 DeepSeek 官方 Search API，并设为默认搜索提供方。
 */
export type Options = {
  /** 覆盖 API Key；留空时依次读取 DEEPSEEK_API_KEY 与 OpenCode 已连接的 DeepSeek 凭据。 */
  apiKey?: string
  /** API 源站，默认 https://api.deepseek.com；用于代理或测试。 */
  baseUrl?: string
  /** 每次搜索返回的结果数，1-50，默认 8。 */
  count?: number
  /** 是否请求页面正文；关闭时优先使用 summary / snippet。默认 false。 */
  needContent?: boolean
  /** 每条结果文本的最大 Unicode 码点数，默认 4000。 */
  maxContentChars?: number
  /** 单次 HTTP 请求超时毫秒数，默认 15000。 */
  timeoutMs?: number
  /** 可重试失败（408/429/5xx/超时/网络错误）的最大重试次数，默认 1。 */
  maxRetries?: number
}

export default Plugin.define({
  id: "deepseek.search",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Options
    const count = clampCount(options.count)
    const maxContentChars = clampContentChars(options.maxContentChars)
    const timeoutMs = clampTimeout(options.timeoutMs)
    const maxRetries = clampRetries(options.maxRetries)
    const needContent = options.needContent === true

    await ctx.websearch.transform((editor) => {
      editor.add({
        id: "deepseek",
        name: "DeepSeek Search",
        execute: async ({ query }, { signal }) => {
          const normalized = normalizeQuery(query)
          const apiKey = await resolveApiKey(ctx as unknown as CredentialContext, options)
          return searchDeepSeek(
            { query: normalized, count, needContent },
            { apiKey, baseUrl: options.baseUrl, signal, timeoutMs, maxRetries, maxContentChars },
          )
        },
      })
      editor.default.set("deepseek")
    })
  },
})
