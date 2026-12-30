import { describe, expect, test } from "bun:test"

import {
  DeepSeekHttpError,
  buildSearchBody,
  charLength,
  clampCount,
  extractCredentialKey,
  mapSearchResults,
  normalizeQuery,
  parseSearchHits,
  requestSearch,
  resolveApiKey,
  searchDeepSeek,
  truncateText,
  type CredentialContext,
} from "./deepseek.ts"

const jsonResponse = (payload: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  })

describe("normalizeQuery", () => {
  test("去除首尾空白并保留查询运算符", () => {
    expect(normalizeQuery("  site:github.com cosmic desktop  ")).toBe("site:github.com cosmic desktop")
  })

  test("拒绝空查询", () => {
    expect(() => normalizeQuery("   ")).toThrow("query 不能为空")
    expect(() => normalizeQuery(42)).toThrow("query 必须是字符串")
  })

  test("按 Unicode 码点校验 10000 字符上限", () => {
    expect(normalizeQuery("x".repeat(10_000))).toHaveLength(10_000)
    expect(() => normalizeQuery("x".repeat(10_001))).toThrow("超过接口上限 10000")
    expect(charLength("😀".repeat(10_000))).toBe(10_000)
    expect(normalizeQuery("😀".repeat(10_000))).toBe("😀".repeat(10_000))
  })
})

describe("clampCount", () => {
  test("缺省、边界与非法类型", () => {
    expect(clampCount(undefined)).toBe(8)
    expect(clampCount(0)).toBe(1)
    expect(clampCount(51)).toBe(50)
    expect(clampCount(3.6)).toBe(4)
    expect(clampCount(Number.NaN)).toBe(8)
    expect(clampCount("5")).toBe(8)
  })
})

describe("truncateText", () => {
  test("按码点截断且不切开 emoji", () => {
    expect(truncateText("😀😀😀", 2)).toEqual({ text: "😀😀", truncated: true })
    expect(truncateText("abc", 3)).toEqual({ text: "abc", truncated: false })
  })
})

describe("buildSearchBody", () => {
  test("默认只发送 query 与 count", () => {
    expect(buildSearchBody({ query: " cosmic " })).toEqual({ query: "cosmic", count: 8 })
  })

  test("按需携带 need_content、ori_question 与 localization", () => {
    expect(
      buildSearchBody({
        query: "cosmic",
        count: 5,
        needContent: false,
        oriQuestion: "  COSMIC 桌面成熟了吗  ",
        localization: " 1.2.3.4 ",
      }),
    ).toEqual({
      query: "cosmic",
      count: 5,
      need_content: false,
      ori_question: "COSMIC 桌面成熟了吗",
      localization: "1.2.3.4",
    })
  })

  test("忽略空白可选字段并截断超长 ori_question", () => {
    expect(buildSearchBody({ query: "cosmic", oriQuestion: "   ", localization: " " })).toEqual({
      query: "cosmic",
      count: 8,
    })
    const body = buildSearchBody({ query: "cosmic", oriQuestion: "x".repeat(10_005) })
    expect(body.ori_question).toHaveLength(10_000)
  })
})

describe("parseSearchHits", () => {
  test("过滤缺少 url 或字段类型不符的条目", () => {
    const hits = parseSearchHits({
      type: "text",
      results: [
        { title: " A ", url: " https://a.example ", summary: "S", date: "2026-12-01T10:00:00+08:00", authority: 3 },
        { title: "no url" },
        "not an object",
        { url: "https://b.example", title: 123, summary: "  ", snippet: "N", rerank_score: 2.5 },
      ],
    })

    expect(hits).toEqual([
      { url: "https://a.example", title: "A", summary: "S", date: "2026-12-01T10:00:00+08:00", authority: 3 },
      { url: "https://b.example", snippet: "N", rerank_score: 2.5 },
    ])
  })

  test("响应缺少 results 数组时报错", () => {
    expect(() => parseSearchHits({ type: "text" })).toThrow("缺少 results 数组")
    expect(() => parseSearchHits("oops")).toThrow("缺少 results 数组")
  })
})

describe("mapSearchResults", () => {
  const hit = {
    url: "https://example.com",
    title: "标题",
    summary: "摘要",
    snippet: "片段",
    content: "正文",
    date: "2026-12-01T10:00:00+08:00",
  }

  test("默认优先 summary，再回退 snippet，不读取 content", () => {
    expect(mapSearchResults([hit])[0]).toEqual({
      url: "https://example.com",
      title: "标题",
      content: "摘要",
      time: { published: Date.parse(hit.date) },
    })
    expect(mapSearchResults([{ ...hit, summary: "" }])[0].content).toBe("片段")
    expect(mapSearchResults([{ url: hit.url, summary: "", snippet: "" }])[0].content).toBeUndefined()
  })

  test("needContent 开启时优先正文，正文为空则回退", () => {
    expect(mapSearchResults([hit], { needContent: true })[0].content).toBe("正文")
    expect(mapSearchResults([{ ...hit, content: "  " }], { needContent: true })[0].content).toBe("摘要")
  })

  test("截断过长内容到指定码点数", () => {
    const long = "😀".repeat(300)
    const result = mapSearchResults([{ url: hit.url, summary: long }], { maxContentChars: 200 })[0]
    expect(charLength(result.content!)).toBe(200)
    expect(result.content).toBe("😀".repeat(200))
  })

  test("无效或缺失日期返回空 time，缺失标题时省略 title", () => {
    expect(mapSearchResults([{ url: hit.url, date: "not-a-date" }])[0]).toEqual({
      url: hit.url,
      time: {},
    })
    expect(mapSearchResults([{ url: hit.url }])[0].title).toBeUndefined()
  })
})

describe("resolveApiKey", () => {
  const ctxWith = (credential: unknown): CredentialContext => ({
    integration: {
      connection: {
        active: async (provider) => (provider === "deepseek" ? { id: "conn-1" } : null),
        resolve: async () => credential,
      },
    },
  })
  const emptyEnv = {}

  test("options.apiKey 优先于环境变量与已连接凭据", async () => {
    const key = await resolveApiKey(ctxWith({ type: "key", key: "stored-key" }), { apiKey: "  option-key  " }, {
      DEEPSEEK_API_KEY: "env-key",
    })
    expect(key).toBe("option-key")
  })

  test("其次读取 DEEPSEEK_API_KEY", async () => {
    const key = await resolveApiKey(ctxWith({ type: "key", key: "stored-key" }), {}, {
      DEEPSEEK_API_KEY: "  env-key  ",
    })
    expect(key).toBe("env-key")
  })

  test("没有环境变量时读取 OpenCode 已连接的 DeepSeek 凭据", async () => {
    const key = await resolveApiKey(ctxWith({ type: "key", key: "  stored-key  " }), {}, emptyEnv)
    expect(key).toBe("stored-key")
  })

  test("没有任何可用 Key 时给出明确提示", async () => {
    await expect(resolveApiKey(ctxWith({ type: "oauth" }), {}, emptyEnv)).rejects.toThrow("未找到 API Key")
    const failing: CredentialContext = {
      integration: {
        connection: {
          active: async () => {
            throw new Error("connection unavailable")
          },
          resolve: async () => undefined,
        },
      },
    }
    await expect(resolveApiKey(failing, {}, emptyEnv)).rejects.toThrow("未找到 API Key")
    expect(extractCredentialKey({ type: "key", key: "  " })).toBeUndefined()
  })
})

describe("searchDeepSeek 请求契约", () => {
  test("发送正确请求并映射结果", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! })
      return jsonResponse({
        type: "text",
        results: [
          {
            title: "COSMIC 1.12",
            url: "https://example.com/cosmic",
            summary: "摘要文本",
            snippet: "片段文本",
            date: "2026-12-01T10:00:00+08:00",
          },
        ],
      })
    }) as typeof fetch

    const results = await searchDeepSeek(
      { query: "  cosmic desktop  ", count: 2, needContent: false },
      { apiKey: "sk-test-key", baseUrl: "https://proxy.example.com///", fetchImpl },
    )

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe("https://proxy.example.com/v1/tools/search")
    expect(calls[0].init.method).toBe("POST")
    const headers = calls[0].init.headers as Record<string, string>
    expect(headers.Authorization).toBe("Bearer sk-test-key")
    expect(headers["Content-Type"]).toBe("application/json")
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      query: "cosmic desktop",
      count: 2,
      need_content: false,
    })
    expect(results).toEqual([
      {
        url: "https://example.com/cosmic",
        title: "COSMIC 1.12",
        content: "摘要文本",
        time: { published: Date.parse("2026-12-01T10:00:00+08:00") },
      },
    ])
  })

  test("缺少 API Key 时不发请求", async () => {
    let called = false
    const fetchImpl = (async () => {
      called = true
      return jsonResponse({ results: [] })
    }) as typeof fetch
    await expect(requestSearch({ query: "cosmic" }, { apiKey: "  ", fetchImpl })).rejects.toThrow("缺少 API Key")
    expect(called).toBe(false)
  })
})

describe("searchDeepSeek 重试与错误处理", () => {
  const okResults = { type: "text", results: [{ title: "ok", url: "https://example.com/ok", summary: "ok" }] }

  test("429 按 Retry-After 等待后重试成功", async () => {
    let calls = 0
    const delays: number[] = []
    const fetchImpl = (async () => {
      calls++
      if (calls === 1) return new Response("slow down", { status: 429, headers: { "Retry-After": "2" } })
      return jsonResponse(okResults)
    }) as typeof fetch

    const results = await searchDeepSeek(
      { query: "cosmic" },
      { apiKey: "k", fetchImpl, sleepImpl: async (ms) => { delays.push(ms) } },
    )

    expect(calls).toBe(2)
    expect(delays).toEqual([2000])
    expect(results[0].url).toBe("https://example.com/ok")
  })

  test("503 无 Retry-After 时使用指数退避并重试成功", async () => {
    let calls = 0
    const delays: number[] = []
    const fetchImpl = (async () => {
      calls++
      if (calls === 1) return new Response("upstream", { status: 503 })
      return jsonResponse(okResults)
    }) as typeof fetch

    const results = await searchDeepSeek(
      { query: "cosmic" },
      { apiKey: "k", fetchImpl, sleepImpl: async (ms) => { delays.push(ms) } },
    )

    expect(calls).toBe(2)
    expect(delays).toEqual([300])
    expect(results).toHaveLength(1)
  })

  test("网络层 TypeError 会重试，非法 JSON 不会重试", async () => {
    let calls = 0
    const networkFetch = (async () => {
      calls++
      if (calls === 1) throw new TypeError("network down")
      return jsonResponse(okResults)
    }) as typeof fetch
    const delays: number[] = []
    await searchDeepSeek(
      { query: "cosmic" },
      { apiKey: "k", fetchImpl: networkFetch, sleepImpl: async (ms) => { delays.push(ms) } },
    )
    expect(calls).toBe(2)
    expect(delays).toEqual([300])

    let badCalls = 0
    const badJsonFetch = (async () => {
      badCalls++
      return new Response("<html>oops</html>", { status: 200 })
    }) as typeof fetch
    await expect(
      searchDeepSeek({ query: "cosmic" }, { apiKey: "k", fetchImpl: badJsonFetch, maxRetries: 3 }),
    ).rejects.toThrow("不是合法 JSON")
    expect(badCalls).toBe(1)
  })

  test("401 不重试，并在错误中隐藏回显的 API Key", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      return new Response("bad key sk-secret-token", { status: 401 })
    }) as typeof fetch

    try {
      await searchDeepSeek({ query: "cosmic" }, { apiKey: "sk-secret-token", fetchImpl, maxRetries: 3 })
      throw new Error("should have thrown")
    } catch (error) {
      expect(error).toBeInstanceOf(DeepSeekHttpError)
      const httpError = error as DeepSeekHttpError
      expect(httpError.status).toBe(401)
      expect(httpError.message).toContain("API Key 无效")
      expect(httpError.message).not.toContain("sk-secret-token")
      expect(httpError.body).toContain("[redacted]")
    }
    expect(calls).toBe(1)
  })

  test("402 提示余额不足且不重试，400 也不重试", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      return new Response("insufficient balance", { status: 402 })
    }) as typeof fetch
    await expect(
      searchDeepSeek({ query: "cosmic" }, { apiKey: "k", fetchImpl, maxRetries: 3 }),
    ).rejects.toThrow("账户余额不足")
    expect(calls).toBe(1)

    let badCalls = 0
    const badFetch = (async () => {
      badCalls++
      return new Response("invalid query", { status: 400 })
    }) as typeof fetch
    await expect(
      searchDeepSeek({ query: "cosmic" }, { apiKey: "k", fetchImpl: badFetch, maxRetries: 3 }),
    ).rejects.toThrow("请求无效")
    expect(badCalls).toBe(1)
  })

  test("重试次数用尽后抛出最后的 HTTP 错误", async () => {
    let calls = 0
    const delays: number[] = []
    const fetchImpl = (async () => {
      calls++
      return new Response("upstream", { status: 503 })
    }) as typeof fetch
    await expect(
      searchDeepSeek(
        { query: "cosmic" },
        { apiKey: "k", fetchImpl, maxRetries: 2, sleepImpl: async (ms) => { delays.push(ms) } },
      ),
    ).rejects.toThrow("上游服务错误")
    expect(calls).toBe(3)
    expect(delays).toEqual([300, 600])
  })

  test("maxRetries 为 0 时只请求一次", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      return new Response("upstream", { status: 503 })
    }) as typeof fetch
    await expect(
      searchDeepSeek({ query: "cosmic" }, { apiKey: "k", fetchImpl, maxRetries: 0 }),
    ).rejects.toThrow("上游服务错误")
    expect(calls).toBe(1)
  })

  test("单次请求超时后报错，且不把超时误报为取消", async () => {
    let calls = 0
    const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
      calls++
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))
      })
    }) as typeof fetch

    await expect(
      searchDeepSeek({ query: "cosmic" }, { apiKey: "k", fetchImpl, timeoutMs: 100, maxRetries: 0 }),
    ).rejects.toThrow("请求超时（100ms）")
    expect(calls).toBe(1)
  })

  test("调用方取消时立即传播取消原因且不重试", async () => {
    const controller = new AbortController()
    const reason = new DOMException("cancelled", "AbortError")
    let calls = 0
    const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
      calls++
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))
      })
    }) as typeof fetch

    const pending = searchDeepSeek(
      { query: "cosmic" },
      { apiKey: "k", fetchImpl, signal: controller.signal, maxRetries: 2, timeoutMs: 5000 },
    )
    controller.abort(reason)

    try {
      await pending
      throw new Error("should have thrown")
    } catch (error) {
      expect(error).toBe(reason)
    }
    expect(calls).toBe(1)
  })

  test("调用前已取消时不发请求", async () => {
    const controller = new AbortController()
    const reason = new DOMException("cancelled", "AbortError")
    controller.abort(reason)
    let called = false
    const fetchImpl = (async () => {
      called = true
      return jsonResponse(okResults)
    }) as typeof fetch

    try {
      await searchDeepSeek({ query: "cosmic" }, { apiKey: "k", fetchImpl, signal: controller.signal })
      throw new Error("should have thrown")
    } catch (error) {
      expect(error).toBe(reason)
    }
    expect(called).toBe(false)
  })
})
