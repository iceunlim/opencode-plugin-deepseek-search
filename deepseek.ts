/**
 * DeepSeek Search API 的纯函数与请求封装。
 * 不依赖 OpenCode 运行时，外部输入在边界处做运行时校验，便于用 bun:test 单独测试。
 *
 * API 文档：https://api-docs.deepseek.com/guides/search
 */

export const DEFAULT_BASE_URL = "https://api.deepseek.com"
export const SEARCH_PATH = "/v1/tools/search"

/** DeepSeek 规定 query 与 ori_question 最多 10000 个 Unicode 字符。 */
export const MAX_QUERY_LENGTH = 10_000

export const MIN_COUNT = 1
export const MAX_COUNT = 50
export const DEFAULT_COUNT = 8

export const MIN_CONTENT_CHARS = 200
export const MAX_CONTENT_CHARS = 50_000
export const DEFAULT_MAX_CONTENT_CHARS = 4000

export const MIN_TIMEOUT_MS = 100
export const MAX_TIMEOUT_MS = 120_000
export const DEFAULT_TIMEOUT_MS = 15_000

export const MAX_RETRIES_LIMIT = 3
export const DEFAULT_MAX_RETRIES = 1

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504])

export type DeepSeekHit = {
  title?: string
  url: string
  snippet?: string
  summary?: string
  content?: string
  date?: string
  site_name?: string
  rerank_score?: number
  authority?: number
}

export type SearchResult = {
  url: string
  title?: string
  content?: string
  time: { published?: number }
}

export type SearchRequest = {
  query: string
  count?: number
  needContent?: boolean
  oriQuestion?: string
  localization?: string
}

export type SearchDeps = {
  apiKey: string
  baseUrl?: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  timeoutMs?: number
  maxRetries?: number
  maxContentChars?: number
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export type ApiKeyOptions = {
  apiKey?: string
}

/** 只声明用到的 OpenCode 连接接口，避免纯函数模块依赖 @opencode/plugin。 */
export type CredentialContext = {
  integration: {
    connection: {
      active(provider: string): Promise<unknown>
      resolve(connection: unknown): Promise<unknown>
    }
  }
}

export type SearchRequestBody = {
  query: string
  count: number
  need_content?: boolean
  ori_question?: string
  localization?: string
}

/** 对外的 HTTP 错误，body 已截断并移除 API Key，可安全展示给模型和用户。 */
export class DeepSeekHttpError extends Error {
  readonly status: number
  readonly body: string
  readonly retryAfterMs: number | undefined

  constructor(status: number, body: string, retryAfterMs?: number) {
    super(`DeepSeek Search ${describeHttpStatus(status)} (HTTP ${status})${body ? `：${body}` : ""}`)
    this.name = "DeepSeekHttpError"
    this.status = status
    this.body = body
    this.retryAfterMs = retryAfterMs
  }
}

function describeHttpStatus(status: number): string {
  if (status === 400) return "请求无效（query 或参数不合法）"
  if (status === 401) return "API Key 无效"
  if (status === 402) return "账户余额不足"
  if (status === 403) return "请求被安全策略拒绝"
  if (status === 408) return "请求超时"
  if (status === 413) return "请求体过大"
  if (status === 429) return "触发限流（QPS 超限）"
  if (status >= 500) return "上游服务错误"
  return "请求失败"
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.round(value), min), max)
}

export function clampCount(value: unknown, fallback = DEFAULT_COUNT): number {
  return clampInteger(value, MIN_COUNT, MAX_COUNT, fallback)
}

export function clampContentChars(value: unknown): number {
  return clampInteger(value, MIN_CONTENT_CHARS, MAX_CONTENT_CHARS, DEFAULT_MAX_CONTENT_CHARS)
}

export function clampTimeout(value: unknown): number {
  return clampInteger(value, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
}

export function clampRetries(value: unknown): number {
  return clampInteger(value, 0, MAX_RETRIES_LIMIT, DEFAULT_MAX_RETRIES)
}

export function charLength(value: string): number {
  return [...value].length
}

/** 按 Unicode 码点截断，避免把代理对从中间切开。 */
export function truncateText(text: string, limit: number): { text: string; truncated: boolean } {
  let chars = 0
  let end = 0
  for (const point of text) {
    if (chars >= limit) return { text: text.slice(0, end), truncated: true }
    end += point.length
    chars++
  }
  return { text, truncated: false }
}

export function normalizeQuery(query: unknown): string {
  if (typeof query !== "string") throw new Error("DeepSeek Search：query 必须是字符串。")
  const trimmed = query.trim()
  if (!trimmed) throw new Error("DeepSeek Search：query 不能为空。")
  const length = charLength(trimmed)
  if (length > MAX_QUERY_LENGTH) {
    throw new Error(`DeepSeek Search：query 有 ${length} 个字符，超过接口上限 ${MAX_QUERY_LENGTH}。`)
  }
  return trimmed
}

export function buildSearchBody(request: SearchRequest): SearchRequestBody {
  const body: SearchRequestBody = {
    query: normalizeQuery(request.query),
    count: clampCount(request.count),
  }

  if (typeof request.needContent === "boolean") body.need_content = request.needContent

  const ori = typeof request.oriQuestion === "string" ? request.oriQuestion.trim() : ""
  if (ori) body.ori_question = truncateText(ori, MAX_QUERY_LENGTH).text

  const localization = typeof request.localization === "string" ? request.localization.trim() : ""
  if (localization) body.localization = localization

  return body
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 校验 DeepSeek 返回值并丢弃缺少 url 或类型不符的条目。 */
export function parseSearchHits(payload: unknown): DeepSeekHit[] {
  if (!isRecord(payload) || !Array.isArray(payload.results)) {
    throw new Error("DeepSeek Search：响应格式异常，缺少 results 数组。")
  }

  const hits: DeepSeekHit[] = []
  for (const raw of payload.results) {
    if (!isRecord(raw)) continue
    const url = typeof raw.url === "string" ? raw.url.trim() : ""
    if (!url) continue

    const hit: DeepSeekHit = { url }
    const title = typeof raw.title === "string" ? raw.title.trim() : ""
    if (title) hit.title = title
    for (const key of ["snippet", "summary", "content"] as const) {
      const value = raw[key]
      if (typeof value === "string" && value.trim()) hit[key] = value
    }
    if (typeof raw.date === "string" && raw.date.trim()) hit.date = raw.date.trim()
    if (typeof raw.site_name === "string" && raw.site_name.trim()) hit.site_name = raw.site_name.trim()
    if (typeof raw.rerank_score === "number" && Number.isFinite(raw.rerank_score)) hit.rerank_score = raw.rerank_score
    if (typeof raw.authority === "number" && Number.isFinite(raw.authority)) hit.authority = raw.authority
    hits.push(hit)
  }
  return hits
}

type ResultTextOptions = {
  needContent?: boolean
  maxContentChars?: number
}

function resultText(hit: DeepSeekHit, options: ResultTextOptions): string {
  const limit = clampContentChars(options.maxContentChars)
  const candidates = options.needContent ? [hit.content, hit.summary, hit.snippet] : [hit.summary, hit.snippet]
  const text = candidates.find((candidate) => typeof candidate === "string" && candidate.trim())
  return text ? truncateText(text, limit).text : ""
}

export function toSearchResult(hit: DeepSeekHit, options: ResultTextOptions = {}): SearchResult {
  const content = resultText(hit, options)
  const published = hit.date ? Date.parse(hit.date) : Number.NaN
  const result: SearchResult = {
    url: hit.url,
    time: Number.isFinite(published) ? { published } : {},
  }
  if (hit.title) result.title = hit.title
  if (content) result.content = content
  return result
}

export function mapSearchResults(hits: readonly DeepSeekHit[], options: ResultTextOptions = {}): SearchResult[] {
  return hits.map((hit) => toSearchResult(hit, options))
}

export function extractCredentialKey(credential: unknown): string | undefined {
  if (!isRecord(credential)) return undefined
  if (credential.type !== "key" || typeof credential.key !== "string") return undefined
  const key = credential.key.trim()
  return key ? key : undefined
}

/** Key 解析顺序：插件 options.apiKey → 环境变量 DEEPSEEK_API_KEY → OpenCode 中已连接的 DeepSeek 凭据。 */
export async function resolveApiKey(
  ctx: CredentialContext,
  options: ApiKeyOptions,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const override = typeof options.apiKey === "string" ? options.apiKey.trim() : ""
  if (override) return override

  const fromEnv = typeof env.DEEPSEEK_API_KEY === "string" ? env.DEEPSEEK_API_KEY.trim() : ""
  if (fromEnv) return fromEnv

  try {
    const connection = await ctx.integration.connection.active("deepseek")
    if (connection) {
      const key = extractCredentialKey(await ctx.integration.connection.resolve(connection))
      if (key) return key
    }
  } catch {
    // 连接查询失败时统一返回下方明确提示，不把内部异常暴露给模型。
  }

  throw new Error(
    "DeepSeek Search：未找到 API Key。请设置环境变量 DEEPSEEK_API_KEY，在插件 options.apiKey 中提供，或在 OpenCode 里连接 DeepSeek。",
  )
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError")
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortReason(signal!))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })

function formatErrorBody(raw: string, apiKey: string): string {
  const redacted = apiKey ? raw.replaceAll(apiKey, "[redacted]") : raw
  return redacted.replace(/\s+/g, " ").trim().slice(0, 300)
}

function parseRetryAfter(response: Response): number | undefined {
  if (response.status !== 429) return undefined
  const header = response.headers.get("retry-after")
  if (!header) return undefined
  const seconds = Number(header)
  if (!Number.isFinite(seconds) || seconds < 0) return undefined
  return Math.min(seconds * 1000, 5000)
}

async function postSearch(body: SearchRequestBody, deps: SearchDeps, timeoutMs: number): Promise<unknown> {
  const base = (deps.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")
  const fetchImpl = deps.fetchImpl ?? fetch
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeoutSignal]) : timeoutSignal

  deps.signal?.throwIfAborted()
  const response = await fetchImpl(`${base}${SEARCH_PATH}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${deps.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
    signal,
  })
  const text = await response.text()

  if (!response.ok) {
    throw new DeepSeekHttpError(response.status, formatErrorBody(text, deps.apiKey), parseRetryAfter(response))
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error("DeepSeek Search：响应不是合法 JSON。")
  }
}

function isTimeoutError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "TimeoutError"
}

function isRetryable(error: unknown): boolean {
  if (error instanceof DeepSeekHttpError) return RETRYABLE_STATUSES.has(error.status)
  if (isTimeoutError(error)) return true
  // fetch 在连接失败、DNS 失败等网络层错误上抛 TypeError。
  return error instanceof TypeError
}

function retryDelay(error: unknown, attempt: number): number {
  if (error instanceof DeepSeekHttpError && error.retryAfterMs !== undefined) return error.retryAfterMs
  return Math.min(300 * 2 ** attempt, 3000)
}

/** 调用 Search API 并返回校验后的原始条目；可重试失败最多重试 maxRetries 次。 */
export async function requestSearch(request: SearchRequest, deps: SearchDeps): Promise<DeepSeekHit[]> {
  if (typeof deps.apiKey !== "string" || !deps.apiKey.trim()) {
    throw new Error("DeepSeek Search：缺少 API Key。")
  }

  const body = buildSearchBody(request)
  const timeoutMs = clampTimeout(deps.timeoutMs)
  const maxRetries = clampRetries(deps.maxRetries)
  const sleep = deps.sleepImpl ?? defaultSleep

  for (let attempt = 0; ; attempt++) {
    deps.signal?.throwIfAborted()
    try {
      return parseSearchHits(await postSearch(body, deps, timeoutMs))
    } catch (error) {
      if (deps.signal?.aborted) throw error
      if (!isRetryable(error) || attempt >= maxRetries) {
        if (isTimeoutError(error)) {
          throw new Error(`DeepSeek Search：请求超时（${timeoutMs}ms）。`)
        }
        throw error
      }
      await sleep(retryDelay(error, attempt), deps.signal)
    }
  }
}

export async function searchDeepSeek(request: SearchRequest, deps: SearchDeps): Promise<SearchResult[]> {
  const hits = await requestSearch(request, deps)
  return mapSearchResults(hits, {
    needContent: request.needContent === true,
    maxContentChars: deps.maxContentChars,
  })
}
