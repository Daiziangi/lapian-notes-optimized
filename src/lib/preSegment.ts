import type { Project, Segment, Subtitle } from '../types'
import { secondsToTimecode } from './timecode'

// 本地预分段:纯前端零网络的启发式粗分段。
// 用字幕静默(对白 gap)、片头片尾静默、字幕密度骤变找候选切点,把影片切成 8-20 段,
// 给 AI 包 prompt 当「参考分段(仅供参考可自由调整)」,也能直接铺一条临时时间轴。
// 只做粗切:confidence 固定 0.2,标题是「片段N 00:00-12:30」式的占位,AI 结果到了再覆盖。

export const PRE_SEGMENT_CONFIDENCE = 0.2
// 对白静默超过这个秒数才算候选切点:25 秒以上的冷场通常是场景切换
export const PRE_SEGMENT_GAP_SECONDS = 25
// 两个候选切点至少隔这么远,避免把一个转场切成两刀
const MIN_CUT_SPACING_SECONDS = 60
// 密度观察窗:每窗秒数与窗口滑动步长
const DENSITY_WINDOW_SECONDS = 60
const DENSITY_STEP_SECONDS = 30
// 窗口字幕数从这么多掉到 0 视为密度骤变(对白密集→完全静默)
const DENSITY_DROP_FROM = 3
export const PRE_SEGMENT_MIN_COUNT = 8
export const PRE_SEGMENT_MAX_COUNT = 20

export interface PreSegment {
  startTime: number
  endTime: number
  title: string
  confidence: number
}

// 找出所有候选切点秒数(升序、去重、间距过滤)
export function findPreSegmentCuts(subtitles: Subtitle[], duration: number): number[] {
  const safeDuration = Math.max(0, duration)
  if (!subtitles.length || !safeDuration) return []
  const sorted = [...subtitles].sort((a, b) => a.startTime - b.startTime)
  const rawCuts: { time: number; weight: number }[] = []

  // 片头静默:第一句字幕之前的空白(超过 15 秒才值得切,片头厂标/音乐段落)
  const firstStart = sorted[0].startTime
  if (firstStart > 15) {
    rawCuts.push({ time: firstStart, weight: firstStart })
  }
  // 片尾静默:最后一句字幕之后的空白
  const lastEnd = sorted[sorted.length - 1].endTime
  if (safeDuration - lastEnd > 15) {
    rawCuts.push({ time: lastEnd, weight: safeDuration - lastEnd })
  }

  // 对白静默 gap:相邻两条字幕之间的冷场,gap 越大越可能是场景切换
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const gapStart = sorted[i].endTime
    const gapEnd = sorted[i + 1].startTime
    const gap = gapEnd - gapStart
    if (gap >= PRE_SEGMENT_GAP_SECONDS) {
      // 切点取 gap 中点,两边画面都留一点余量
      rawCuts.push({ time: (gapStart + gapEnd) / 2, weight: gap })
    }
  }

  // 字幕密度骤变:滑动窗口统计每窗字幕数,密集窗(≥DENSITY_DROP_FROM 条)后紧跟空窗,
  // 且两窗交界附近 10 秒内没有任何字幕,才算密度切点(避免和普通 gap 重复)
  const windowCounts: { start: number; end: number; count: number }[] = []
  for (let start = 0; start < safeDuration; start += DENSITY_STEP_SECONDS) {
    const end = Math.min(start + DENSITY_WINDOW_SECONDS, safeDuration)
    const count = sorted.filter((subtitle) => subtitle.startTime < end && subtitle.endTime > start).length
    windowCounts.push({ start, end, count })
  }
  for (let i = 0; i < windowCounts.length - 1; i += 1) {
    const current = windowCounts[i]
    const next = windowCounts[i + 1]
    if (current.count >= DENSITY_DROP_FROM && next.count === 0) {
      const boundary = next.start
      // 找交界前最后一个字幕的结束点,从那里开始进入静默段
      const nearby = sorted.filter((subtitle) => subtitle.endTime <= boundary + 5 && subtitle.endTime >= boundary - DENSITY_WINDOW_SECONDS)
      const quietAfter = nearby.length ? Math.max(...nearby.map((subtitle) => subtitle.endTime)) : boundary
      if (safeDuration - quietAfter > 12 && quietAfter > MIN_CUT_SPACING_SECONDS) {
        rawCuts.push({ time: quietAfter, weight: DENSITY_DROP_FROM + 5 })
      }
    }
  }

  rawCuts.sort((a, b) => a.time - b.time)
  const cuts: number[] = []
  for (const cut of rawCuts) {
    if (cut.time <= 0 || cut.time >= safeDuration) continue
    // 间距过滤:太近的切点只留权重大的那个(排序后同权重留先到的)
    const last = cuts.length ? cuts[cuts.length - 1] : null
    if (last !== null && cut.time - last < MIN_CUT_SPACING_SECONDS) {
      continue
    }
    cuts.push(cut.time)
  }
  return cuts
}

// 由切点切段;候选不足 8 段时按片长均匀补切到 8 段(粗分段的兜底,保证时间轴不至于太空)
export function buildPreSegments(subtitles: Subtitle[], duration: number): PreSegment[] {
  const safeDuration = Math.max(0, duration)
  if (!safeDuration) return []
  let cuts = findPreSegmentCuts(subtitles, safeDuration)
  if (cuts.length < PRE_SEGMENT_MIN_COUNT - 1) {
    // 均匀补切:候选不够 8 段时,按片长等分出缺少的切点数;
    // 补切点之间的间距是片长决定的,不能用 60 秒间距去重,否则等分切点会被大量吞掉
    const needed = PRE_SEGMENT_MIN_COUNT - 1 - cuts.length
    const even: number[] = []
    for (let i = 1; i <= needed; i += 1) {
      even.push((safeDuration * i) / (needed + 1))
    }
    cuts = [...cuts, ...even].sort((a, b) => a - b)
    const deduped: number[] = []
    for (const cut of cuts) {
      if (!deduped.length || cut - deduped[deduped.length - 1] >= 10) deduped.push(cut)
    }
    cuts = deduped
  }
  // 候选过多时按间距均匀丢弃,保住 8-20 段的上限
  while (cuts.length > PRE_SEGMENT_MAX_COUNT - 1) {
    const step = cuts.length / (PRE_SEGMENT_MAX_COUNT - 1)
    cuts = Array.from({ length: PRE_SEGMENT_MAX_COUNT - 1 }, (_, i) => cuts[Math.floor(i * step)])
  }

  const boundaries = [0, ...cuts, safeDuration]
  const segments: PreSegment[] = []
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const startTime = boundaries[i]
    const endTime = boundaries[i + 1]
    if (endTime - startTime < 5) continue // 碎段直接并入相邻段,不值得单独占一格
    segments.push({
      startTime,
      endTime,
      title: `片段${segments.length + 1} ${secondsToTimecode(startTime)}-${secondsToTimecode(endTime)}`,
      confidence: PRE_SEGMENT_CONFIDENCE,
    })
  }
  return segments
}

// 附到 AI 任务说明末尾的「参考分段」文本
export function buildPreSegmentReferenceText(preSegments: PreSegment[]): string {
  if (!preSegments.length) return ''
  const lines = preSegments.map(
    (segment, index) =>
      `${index + 1}. ${secondsToTimecode(segment.startTime)}-${secondsToTimecode(segment.endTime)}: ${segment.title}`,
  )
  return [
    '',
    '参考分段（仅供参考可自由调整，鼓励按真实剧情变化重切）：',
    ...lines,
  ].join('\n')
}

// 把预分段铺成真正的 Segment(落到最近的帧上);已有分段时由调用方决定覆盖或保留
export function preSegmentsToProjectSegments(project: Project, preSegments: PreSegment[]): Segment[] {
  if (!preSegments.length || !project.frames.length) return []
  const now = new Date().toISOString()
  const sortedFrames = [...project.frames].sort((a, b) => a.time - b.time)
  return preSegments.map((pre) => {
    const startFrame = nearestFrame(sortedFrames, pre.startTime)
    const endFrame = nearestFrame(sortedFrames, pre.endTime)
    return {
      id: `preseg_${Math.round(pre.startTime)}_${Math.round(pre.endTime)}`,
      startFrameId: startFrame?.id ?? sortedFrames[0].id,
      endFrameId: endFrame?.id ?? sortedFrames[sortedFrames.length - 1].id,
      startTime: pre.startTime,
      endTime: pre.endTime,
      // 预分段没有足够信息判断类型,统一用推进,等 AI 覆盖
      type: '推进',
      title: pre.title,
      color: '#9ca3af',
      aiGenerated: true,
      confidence: pre.confidence,
      notes: '本地粗分段（启发式预分段），AI 分析结果导入后会被覆盖。',
      createdAt: now,
      updatedAt: now,
    }
  })
}

function nearestFrame(sortedFrames: Project['frames'], time: number) {
  let best = sortedFrames[0]
  let bestDiff = Math.abs(best.time - time)
  for (const frame of sortedFrames) {
    const diff = Math.abs(frame.time - time)
    if (diff < bestDiff) {
      best = frame
      bestDiff = diff
    }
  }
  return best
}
