import type { Project } from '../types'
import { secondsToTimecode } from './timecode'

// 节奏库:把已完成 AI 分析的项目提炼成「节奏画像」——只读聚合,不改 projectStore 的 schema。
// 画像覆盖:段落时长分布、type 序列、pivot/key 节点间隔、观众曲线峰谷间隔、前后段强度差。
// 多部片的画像可以横向对比,也能导出成「节奏模板」给剪映剪辑风格当输入。

export interface RhythmProfile {
  projectId: string
  title: string
  duration: number
  generatedAt: string
  segmentCount: number
  // 段落时长:平均/中位/最长/最短(秒)
  avgSegmentSeconds: number
  medianSegmentSeconds: number
  maxSegmentSeconds: number
  minSegmentSeconds: number
  // type 序列(按时间顺序)与各 type 出现次数
  typeSequence: string[]
  typeCounts: Record<string, number>
  // 高潮位置:高潮段或全片强度最高曲线点在片长中的占比(0-1),越靠后越接近经典三幕
  climaxPositionRatio: number | null
  // 节拍密度:观众曲线点数 / 每 10 分钟
  beatDensityPerTenMinutes: number | null
  // pivot/key 结构节点之间的平均间隔(秒)
  keyNodeAvgGapSeconds: number | null
  // 观众曲线峰谷(importance peak/low 或 intensity 局部极值)平均间隔(秒)
  peakValleyAvgGapSeconds: number | null
  // 前三段 vs 后三段强度差(平均 intensity),正值=结尾更平,负值=结尾更强
  headTailIntensityDelta: number | null
}

export interface RhythmTemplateExport {
  movie: string
  durationMinutes: number
  segmentCount: number
  averageSegmentSeconds: number
  climaxPositionRatio: number | null
  beatDensityPerTenMinutes: number | null
  keyNodeAvgGapSeconds: number | null
  peakValleyAvgGapSeconds: number | null
  headTailIntensityDelta: number | null
  typeSequence: string[]
  typeCounts: Record<string, number>
}

export function buildRhythmProfile(project: Project): RhythmProfile | null {
  const segments = [...(project.segments ?? [])].sort((a, b) => a.startTime - b.startTime)
  const curve = [...(project.audienceCurvePoints ?? [])].sort((a, b) => a.time - b.time)
  if (!segments.length && !curve.length) return null

  const durations = segments.map((segment) => Math.max(0, segment.endTime - segment.startTime))
  const sortedDurations = [...durations].sort((a, b) => a - b)
  const median = sortedDurations.length
    ? sortedDurations[Math.floor(sortedDurations.length / 2)]
    : 0

  const typeCounts: Record<string, number> = {}
  for (const segment of segments) {
    typeCounts[segment.type] = (typeCounts[segment.type] ?? 0) + 1
  }

  const duration = Math.max(project.duration, 1)

  // 高潮:优先找 type=高潮 的段落中点,没有就找曲线强度最高点
  let climaxPositionRatio: number | null = null
  const climaxSegment = segments.find((segment) => segment.type === '高潮')
  if (climaxSegment) {
    climaxPositionRatio = ((climaxSegment.startTime + climaxSegment.endTime) / 2) / duration
  } else if (curve.length) {
    const strongest = curve.reduce((best, point) => (point.intensity > best.intensity ? point : best), curve[0])
    climaxPositionRatio = strongest.time / duration
  }

  // 结构节点:pivot/key 的段(取中点)+ 曲线上 key/peak 的点,算相邻间隔均值
  const keyNodes: number[] = [
    ...segments
      .filter((segment) => segment.importance === 'pivot' || segment.importance === 'key')
      .map((segment) => (segment.startTime + segment.endTime) / 2),
    ...curve
      .filter((point) => point.importance === 'key' || point.importance === 'peak')
      .map((point) => point.time),
  ].sort((a, b) => a - b)
  const keyNodeAvgGapSeconds = averageAdjacentGap(keyNodes)

  // 峰谷:曲线上 importance peak/low 的点;没有标注时退回局部极值(intensity 高于两侧或低于两侧)
  const peakValleys: number[] = curve
    .filter((point, index) => {
      if (point.importance === 'peak' || point.importance === 'low') return true
      const prev = curve[index - 1]
      const next = curve[index + 1]
      if (!prev || !next) return false
      return (point.intensity >= prev.intensity && point.intensity >= next.intensity) ||
        (point.intensity <= prev.intensity && point.intensity <= next.intensity)
    })
    .map((point) => point.time)
  const peakValleyAvgGapSeconds = averageAdjacentGap(peakValleys)

  // 前三段 vs 后三段强度:段没有 intensity,用段中点附近最近的曲线点近似;
  // 没有曲线时用段数占比权重退化(都拿不到就给 null)
  const headTailIntensityDelta = computeHeadTailIntensityDelta(segments, curve)

  return {
    projectId: project.id,
    title: project.projectTitle || project.filmTitle || '未命名项目',
    duration: project.duration,
    generatedAt: new Date().toISOString(),
    segmentCount: segments.length,
    avgSegmentSeconds: durations.length ? durations.reduce((sum, item) => sum + item, 0) / durations.length : 0,
    medianSegmentSeconds: median,
    maxSegmentSeconds: durations.length ? Math.max(...durations) : 0,
    minSegmentSeconds: durations.length ? Math.min(...durations) : 0,
    typeSequence: segments.map((segment) => segment.type),
    typeCounts,
    climaxPositionRatio,
    beatDensityPerTenMinutes: curve.length ? (curve.length / duration) * 600 : null,
    keyNodeAvgGapSeconds,
    peakValleyAvgGapSeconds,
    headTailIntensityDelta,
  }
}

function averageAdjacentGap(sortedTimes: number[]): number | null {
  if (sortedTimes.length < 2) return null
  let total = 0
  for (let i = 1; i < sortedTimes.length; i += 1) {
    total += sortedTimes[i] - sortedTimes[i - 1]
  }
  return total / (sortedTimes.length - 1)
}

function computeHeadTailIntensityDelta(
  segments: Project['segments'],
  curve: NonNullable<Project['audienceCurvePoints']>,
): number | null {
  if (!curve.length || segments.length < 2) return null
  const intensityAt = (time: number): number => {
    let best = curve[0]
    let bestDiff = Math.abs(best.time - time)
    for (const point of curve) {
      const diff = Math.abs(point.time - time)
      if (diff < bestDiff) {
        best = point
        bestDiff = diff
      }
    }
    return best.intensity
  }
  const head = segments.slice(0, 3)
  const tail = segments.slice(-3)
  const headAvg = head.reduce((sum, segment) => sum + intensityAt((segment.startTime + segment.endTime) / 2), 0) / head.length
  const tailAvg = tail.reduce((sum, segment) => sum + intensityAt((segment.startTime + segment.endTime) / 2), 0) / tail.length
  return tailAvg - headAvg
}

// 节奏模板:JSON 形态,可以直接喂给剪映剪辑风格 skill / 其他工具当输入
export function rhythmProfileToJson(profile: RhythmProfile): string {
  const template: RhythmTemplateExport = {
    movie: profile.title,
    durationMinutes: Math.round(profile.duration / 60),
    segmentCount: profile.segmentCount,
    averageSegmentSeconds: Math.round(profile.avgSegmentSeconds),
    climaxPositionRatio: roundOrNull(profile.climaxPositionRatio, 3),
    beatDensityPerTenMinutes: roundOrNull(profile.beatDensityPerTenMinutes, 2),
    keyNodeAvgGapSeconds: roundOrNull(profile.keyNodeAvgGapSeconds, 1),
    peakValleyAvgGapSeconds: roundOrNull(profile.peakValleyAvgGapSeconds, 1),
    headTailIntensityDelta: roundOrNull(profile.headTailIntensityDelta, 1),
    typeSequence: profile.typeSequence,
    typeCounts: profile.typeCounts,
  }
  return JSON.stringify(template, null, 2)
}

// 节奏模板:Markdown 形态,人也能直接读,作为剪映剪辑风格 skill 的输入段落
export function rhythmProfileToMarkdown(profile: RhythmProfile): string {
  const lines = [
    `# 节奏模板：${profile.title}`,
    '',
    `- 片长：约 ${Math.round(profile.duration / 60)} 分钟`,
    `- 段落数：${profile.segmentCount} 段（平均 ${Math.round(profile.avgSegmentSeconds)} 秒/段，中位 ${Math.round(profile.medianSegmentSeconds)} 秒，最长 ${Math.round(profile.maxSegmentSeconds)} 秒，最短 ${Math.round(profile.minSegmentSeconds)} 秒）`,
    profile.climaxPositionRatio !== null
      ? `- 高潮位置：全片 ${Math.round(profile.climaxPositionRatio * 100)}% 处（${secondsToTimecode(profile.climaxPositionRatio * profile.duration)}）`
      : '- 高潮位置：无数据',
    profile.beatDensityPerTenMinutes !== null
      ? `- 节拍密度：每 10 分钟约 ${profile.beatDensityPerTenMinutes.toFixed(1)} 个节拍（观众曲线点）`
      : '- 节拍密度：无数据',
    profile.keyNodeAvgGapSeconds !== null
      ? `- 结构节点间隔：平均 ${Math.round(profile.keyNodeAvgGapSeconds)} 秒一个 pivot/key 节点`
      : '- 结构节点间隔：无数据',
    profile.peakValleyAvgGapSeconds !== null
      ? `- 峰谷间隔：平均 ${Math.round(profile.peakValleyAvgGapSeconds)} 秒一次观众情绪峰/谷转换`
      : '- 峰谷间隔：无数据',
    profile.headTailIntensityDelta !== null
      ? `- 头尾强度差：后三段比前三段 ${profile.headTailIntensityDelta >= 0 ? '强' : '弱'} ${Math.abs(Math.round(profile.headTailIntensityDelta))}（0-100 强度刻度）`
      : '- 头尾强度差：无数据',
    '',
    '## 段落类型序列',
    '',
    profile.typeSequence.map((type, index) => `${index + 1}. ${type}`).join('\n'),
    '',
    '## 类型分布',
    '',
    Object.entries(profile.typeCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([type, count]) => `- ${type}：${count} 段`)
      .join('\n'),
    '',
    '以上数据由「拉片笔记」节奏库自动提取，可复制给剪映剪辑风格 skill 作为节奏参考。',
  ]
  return lines.join('\n')
}

function roundOrNull(value: number | null, digits: number): number | null {
  if (value === null || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

// ---------- 节奏库持久化(IndexedDB,只存画像不存项目) ----------

const dbName = 'lapian-notes-rhythm-store'
const dbVersion = 1
const storeName = 'profiles'

export async function saveRhythmProfile(profile: RhythmProfile): Promise<void> {
  const db = await openDb()
  await runTransaction(db, 'readwrite', (store) => {
    store.put(profile)
  })
}

export async function listRhythmProfiles(): Promise<RhythmProfile[]> {
  const db = await openDb()
  const profiles = await new Promise<RhythmProfile[]>((resolve, reject) => {
    const request = db.transaction(storeName, 'readonly').objectStore(storeName).getAll()
    request.onsuccess = () => resolve(request.result as RhythmProfile[])
    request.onerror = () => reject(request.error)
  })
  return profiles.sort((a, b) => (a.title < b.title ? -1 : 1))
}

export async function deleteRhythmProfile(projectId: string): Promise<void> {
  const db = await openDb()
  await runTransaction(db, 'readwrite', (store) => {
    store.delete(projectId)
  })
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, dbVersion)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName, { keyPath: 'projectId' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function runTransaction(db: IDBDatabase, mode: IDBTransactionMode, work: (store: IDBObjectStore) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
    work(transaction.objectStore(storeName))
  })
}
