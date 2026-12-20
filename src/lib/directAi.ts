import type { Project, Subtitle } from '../types'
import type { Locale } from '../i18n/core'
import { translateText } from '../i18n/translate'
import { buildAiPrompt, buildSrtFromSubtitles } from './framePackage'
import type { LooseSheetInfo } from './framePackage'
import { buildPreSegments, buildPreSegmentReferenceText } from './preSegment'
import { secondsToTimecode } from './timecode'

// AI 直连(BYOK):用户填自己的 API key,一键完成全片分析,替代"打包→上传→导回"的手动流程。
// 请求统一走 OpenAI 兼容的 /chat/completions,由 dev server 的 ai-proxy-server-plugin 转发绕开 CORS。
// key 只存本机 localStorage,不进项目数据,不随备份 ZIP 导出。

export interface DirectAiProvider {
  id: string
  label: string
  baseUrl: string
  defaultModel: string
  vision: boolean
}

// 预设的 baseUrl/model 会过时,全部允许用户改;自定义档从零填。
// 刻意不预设 DeepSeek 等纯文本模型:看不了画面,拆视觉型影片时 techniques/无对白段落/情绪曲线全瞎,
// 预设进来等于引导用户用残血模式。确实要用的走「自定义」+取消勾选拼图,工具会退到纯字幕分析。
export const DIRECT_AI_PROVIDERS: DirectAiProvider[] = [
  { id: 'gemini', label: 'Gemini (Google)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', defaultModel: 'gemini-2.5-flash', vision: true },
  { id: 'kimi', label: 'Kimi (Moonshot)', baseUrl: 'https://api.moonshot.cn/v1', defaultModel: 'kimi-latest', vision: true },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o', vision: true },
  { id: 'claude', label: 'Claude (Anthropic)', baseUrl: 'https://api.anthropic.com/v1', defaultModel: 'claude-opus-5', vision: true },
  { id: 'custom', label: '自定义', baseUrl: '', defaultModel: '', vision: true },
]

export interface DirectAiConfig {
  providerId: string
  baseUrl: string
  model: string
  apiKey: string
  sendFrames: boolean
  // key 的保存范围:默认只在当前标签页会话内(sessionStorage),勾选记住才落 localStorage
  rememberKey?: boolean
}

const CONFIG_STORAGE_KEY = 'lapian-notes.direct-ai.v1'

export function loadDirectAiConfig(): DirectAiConfig {
  try {
    // 会话内保存的优先:同一次会话里覆盖过配置,以最新的为准;勾了记住的会话结束后还能从 localStorage 捞回
    const raw = sessionStorage.getItem(CONFIG_STORAGE_KEY) ?? localStorage.getItem(CONFIG_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DirectAiConfig>
      // 存过的服务商可能已被移出预设(如 DeepSeek),回落默认档
      if (typeof parsed.providerId === 'string' && DIRECT_AI_PROVIDERS.some((item) => item.id === parsed.providerId)) {
        return {
          providerId: parsed.providerId,
          baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
          model: typeof parsed.model === 'string' ? parsed.model : '',
          apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
          sendFrames: parsed.sendFrames !== false,
          rememberKey: parsed.rememberKey === true,
        }
      }
    }
  } catch {
    // 存储损坏时回落默认配置
  }
  const preset = DIRECT_AI_PROVIDERS[0]
  return { providerId: preset.id, baseUrl: preset.baseUrl, model: preset.defaultModel, apiKey: '', sendFrames: preset.vision, rememberKey: false }
}

export function saveDirectAiConfig(config: DirectAiConfig): void {
  try {
    if (config.rememberKey) {
      // 勾了记住:两边都写,会话内读 sessionStorage(最新),会话结束后读 localStorage
      localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config))
      sessionStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config))
    } else {
      // 只会话内保存;同时清掉可能残留的持久化副本,取消勾选立刻生效
      sessionStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config))
      localStorage.removeItem(CONFIG_STORAGE_KEY)
    }
  } catch {
    // 存不进去(隐私模式等)不影响本次分析
  }
}

type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export interface ChatMessage {
  role: 'user'
  content: string | ChatContentPart[]
}

// 组装发给 AI 的单条 user 消息:任务说明 + 字幕全文 + (可选)画面拼图。
// sheets 为空即纯字幕模式,prompt 措辞随之切换(buildAiPrompt 的 direct 分支)。
export async function buildDirectAiMessages(
  project: Project,
  locale: Locale,
  sheets?: { blobs: Blob[]; info: LooseSheetInfo },
): Promise<ChatMessage[]> {
  const prompt = buildAiPrompt(project, locale, sheets?.info, true, buildPreSegments(project.subtitles, project.duration))
  const srt = project.subtitles.length
    ? `${translateText('字幕全文（SRT 格式，时间为全片时间轴）：', locale)}\n\n${buildSrtFromSubtitles(project.subtitles)}`
    : ''
  const textBody = srt ? `${prompt}\n\n${srt}` : prompt

  if (!sheets || !sheets.blobs.length) {
    return [{ role: 'user', content: textBody }]
  }
  const parts: ChatContentPart[] = [{ type: 'text', text: textBody }]
  for (const blob of sheets.blobs) {
    parts.push({ type: 'image_url', image_url: { url: await blobToDataUrl(blob) } })
  }
  return [{ role: 'user', content: parts }]
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(new Error('图片编码失败'))
    reader.readAsDataURL(blob)
  })
}

// ---------- 长片分块分析 ----------
// 长片字幕全文 + 全部拼图一次发进去,多数模型要么超上下文要么中途开始胡编。
// 按时间窗口(每 30 分钟一段)多次调 /api/ai/chat,每段只分析自己的时间范围,
// 最后把各段的 JSON 合并成 aiImport 能直接导入的形态。

// 分块窗口时长:30 分钟一段,一部 3 小时的片子拆 6 段
export const DIRECT_AI_WINDOW_SECONDS = 1800

export interface DirectAiWindow {
  startTime: number
  endTime: number
  index: number
  total: number
  messages: ChatMessage[]
}

function subtitlesInWindow(subtitles: Subtitle[], start: number, end: number): Subtitle[] {
  return subtitles.filter((subtitle) => subtitle.startTime < end && subtitle.endTime >= start)
}

// 把一次直连分析拆成若干时间窗口。片长不超过一个窗口时返回单窗口,行为与
// buildDirectAiMessages 完全一致;拼图只在第一个窗口附带,后续窗口靠字幕续分析。
export async function buildDirectAiWindows(
  project: Project,
  locale: Locale,
  sheets?: { blobs: Blob[]; info: LooseSheetInfo },
): Promise<DirectAiWindow[]> {
  const duration = Math.max(project.duration, 1)
  const windowCount = Math.max(1, Math.ceil(duration / DIRECT_AI_WINDOW_SECONDS))
  if (windowCount === 1) {
    return [{
      startTime: 0,
      endTime: duration,
      index: 0,
      total: 1,
      messages: await buildDirectAiMessages(project, locale, sheets),
    }]
  }

  // 参考分段覆盖全片,每个窗口都带上,让 AI 在自己时间段内对齐参考切分
  const referenceText = buildPreSegmentReferenceText(buildPreSegments(project.subtitles, project.duration))
  const basePrompt = buildAiPrompt(project, locale, sheets?.info, true) + referenceText
  const windows: DirectAiWindow[] = []
  for (let index = 0; index < windowCount; index += 1) {
    const startTime = index * DIRECT_AI_WINDOW_SECONDS
    const endTime = Math.min((index + 1) * DIRECT_AI_WINDOW_SECONDS, duration)
    const header = translateText(
      `【分块分析 ${index + 1}/${windowCount}】影片较长，本次分析按时间分多次发送。本条消息只包含 ${secondsToTimecode(startTime)} 至 ${secondsToTimecode(endTime)} 的字幕，请只针对这个时间段返回 segments（时间为全片时间轴），其余时间段会在后续消息中发送。`,
      locale,
    ) + (index > 0 && sheets?.blobs.length
      ? translateText('画面拼图已在第 1 条消息中附上，本条不再重复发送。', locale)
      : '')
    const windowSubtitles = subtitlesInWindow(project.subtitles, startTime, endTime)
    const srt = windowSubtitles.length
      ? `${translateText('本时间段的字幕（SRT 格式，时间为全片时间轴）：', locale)}\n\n${buildSrtFromSubtitles(windowSubtitles)}`
      : translateText('本时间段没有字幕。', locale)
    const textBody = `${basePrompt}\n\n${header}\n\n${srt}`

    const parts: ChatContentPart[] = [{ type: 'text', text: textBody }]
    // 拼图只挂在第一个窗口,避免每段都重发几十 MB 的图
    if (index === 0 && sheets) {
      for (const blob of sheets.blobs) {
        parts.push({ type: 'image_url', image_url: { url: await blobToDataUrl(blob) } })
      }
    }
    windows.push({ startTime, endTime, index, total: windowCount, messages: [{ role: 'user', content: parts }] })
  }
  return windows
}

export interface DirectAiChunkProgress {
  windowIndex: number
  windowTotal: number
}

// 逐窗口发送 + 合并。网络错误(本地转发接口连不上)最多重试 2 次,业务错误不重试。
// 返回值是合并后的 JSON 文本(或单窗口解析失败时退回原始文本),直接可喂给 aiImport。
export async function runDirectAiAnalysisChunked(
  config: DirectAiConfig,
  project: Project,
  windows: DirectAiWindow[],
  locale: Locale,
  signal?: AbortSignal,
  onProgress?: (progress: DirectAiChunkProgress) => void,
): Promise<string> {
  const parts: ParsedAnalysis[] = []
  for (const window of windows) {
    onProgress?.({ windowIndex: window.index, windowTotal: window.total })
    let text = ''
    let lastError: unknown = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        text = await runDirectAiAnalysis(config, window.messages, locale, signal)
        lastError = null
        break
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') throw error
        // 只有网络层的连不上才值得重试;HTTP 4xx/5xx 是 key/模型的问题,重试也是白烧
        if (error instanceof Error && error.name === 'DirectAiNetworkError') {
          lastError = error
          continue
        }
        throw error
      }
    }
    if (lastError) throw lastError

    const parsed = parseAnalysisJson(text)
    if (!parsed) {
      // 只有单窗口才允许退回原始文本;多块分析缺一块就没法合并,直接报错让用户重跑
      if (windows.length === 1) return text
      throw new Error(translateText(`分块分析的第 ${window.index + 1} 段没有返回可解析的 JSON，请重试。`, locale))
    }
    parts.push(parsed)
  }

  return JSON.stringify(mergeAnalysisParts(project, parts), null, 2)
}

interface ParsedAnalysis {
  storyLines?: unknown
  macroAnalysis?: unknown
  segments?: unknown[]
  audienceCurvePoints?: unknown[]
}

// 宽松提取 AI 回复里的 JSON:先剥代码围栏直接 parse,不行再截首尾大括号
function parseAnalysisJson(text: string): ParsedAnalysis | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)
  const candidates = [fenced?.[1] ?? '', text]
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate) as unknown
      if (isAnalysisObject(value)) return value as ParsedAnalysis
    } catch {
      // 换下一种方式
    }
  }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const value = JSON.parse(text.slice(start, end + 1)) as unknown
      if (isAnalysisObject(value)) return value as ParsedAnalysis
    } catch {
      // 放弃解析
    }
  }
  return null
}

function isAnalysisObject(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      ('segments' in value || 'macroAnalysis' in value || 'storyLines' in value || 'audienceCurvePoints' in value),
  )
}

// 合并规则:segment 数组按窗口顺序拼接;观众曲线拼接;macroAnalysis 用最后一块的汇总
// (最后一块见过全片脉络,全片判断以它为准);剧情线取第一块返回的
function mergeAnalysisParts(project: Project, parts: ParsedAnalysis[]): Record<string, unknown> {
  const segments = parts.flatMap((part) => (Array.isArray(part.segments) ? part.segments : []))
  const curvePoints = parts.flatMap((part) => (Array.isArray(part.audienceCurvePoints) ? part.audienceCurvePoints : []))
  const merged: Record<string, unknown> = {
    movieIdentity: {
      projectTitle: project.projectTitle,
      filmTitle: project.filmTitle,
      sourceVideoName: project.sourceVideoName,
    },
  }
  const storyLines = parts.find((part) => Array.isArray(part.storyLines) && part.storyLines.length)?.storyLines
  if (storyLines) merged.storyLines = storyLines
  const macroAnalysis = [...parts].reverse().find((part) => part.macroAnalysis && typeof part.macroAnalysis === 'object')?.macroAnalysis
  if (macroAnalysis) merged.macroAnalysis = macroAnalysis
  merged.segments = segments
  if (curvePoints.length) merged.audienceCurvePoints = curvePoints
  return merged
}


interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>
  error?: { message?: string } | string
}

export async function runDirectAiAnalysis(
  config: DirectAiConfig,
  messages: ChatMessage[],
  locale: Locale,
  signal?: AbortSignal,
): Promise<string> {
  let response: Response
  try {
    response = await fetch('/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        model: config.model,
        messages,
      }),
      signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    // 打上网络层标记,分块流程只对这类错误重试
    const wrapped = new Error(translateText('无法连接本地转发接口。AI 直连需要在本地 dev server 下使用（run.bat 启动的完整版）。', locale), { cause: error })
    wrapped.name = 'DirectAiNetworkError'
    throw wrapped
  }
  if (response.status === 404) {
    // 静态部署(在线试用版)没有转发接口
    throw new Error(translateText('当前环境没有 AI 转发接口。AI 直连仅完整版可用，在线试用版请下载完整版。', locale))
  }
  const raw = await response.text()
  let data: ChatCompletionResponse | null = null
  try {
    data = JSON.parse(raw) as ChatCompletionResponse
  } catch {
    // 上游返回非 JSON,按错误处理
  }
  if (!response.ok) {
    const detail = extractErrorMessage(data) || raw.slice(0, 300)
    throw new Error(`${translateText('AI 服务返回错误', locale)}(HTTP ${response.status}): ${detail}`)
  }
  const text = extractResponseText(data)
  if (!text.trim()) {
    throw new Error(translateText('AI 返回了空内容，请换个模型或稍后重试。', locale))
  }
  return text
}

function extractErrorMessage(data: ChatCompletionResponse | null): string {
  if (!data?.error) return ''
  if (typeof data.error === 'string') return data.error
  return data.error.message ?? ''
}

// content 可能是纯字符串,也可能是分块数组(部分兼容实现);两种都接
export function extractResponseText(data: ChatCompletionResponse | null): string {
  const content = data?.choices?.[0]?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && (part.type === undefined || part.type === 'text') && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
  }
  return ''
}
