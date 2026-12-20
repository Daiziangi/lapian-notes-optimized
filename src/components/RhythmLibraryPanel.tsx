import { useEffect, useState } from 'react'
import { listLibraryProjects, loadLibraryProject } from '../lib/projectStore'
import {
  buildRhythmProfile,
  deleteRhythmProfile,
  listRhythmProfiles,
  rhythmProfileToJson,
  rhythmProfileToMarkdown,
  saveRhythmProfile,
} from '../lib/rhythmProfile'
import type { RhythmProfile } from '../lib/rhythmProfile'
// 保持 Project 类型引用,面板本身通过 projectStore 读数据
import type { Project } from '../types'

// 节奏库页签:把项目库里已完成 AI 分析的项目提炼成节奏画像,横向对比多部片的节奏,
// 并可导出「节奏模板」(Markdown/JSON)给剪映剪辑风格当输入。只读聚合,不改项目库 schema。

interface Props {
  onClose: () => void
}

// 头尾强度差的显示:正数=后三段更强
function formatDelta(delta: number | null): string {
  if (delta === null) return '—'
  if (Math.abs(delta) < 1) return '持平'
  return delta > 0 ? `尾强 +${Math.round(delta)}` : `头强 ${Math.round(delta)}`
}

export function RhythmLibraryPanel({ onClose }: Props) {
  const [profiles, setProfiles] = useState<RhythmProfile[]>([])
  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState('')

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const summaries = await listLibraryProjects()
        const collected: RhythmProfile[] = []
        for (const summary of summaries) {
          // 只有带分段的项目才有节奏画像,跳过还没分析过的
          if (!summary.segmentCount) continue
          const project = await loadLibraryProject(summary.id)
          if (!project) continue
          const profile = buildRhythmProfile(project)
          if (profile) collected.push(profile)
        }
        if (!cancelled) setProfiles(collected)
      } catch (error) {
        if (!cancelled) setStatus(`读取项目库失败：${error instanceof Error ? error.message : String(error)}`)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [])

  function download(profile: RhythmProfile, kind: 'markdown' | 'json') {
    const content = kind === 'markdown' ? rhythmProfileToMarkdown(profile) : rhythmProfileToJson(profile)
    const extension = kind === 'markdown' ? 'md' : 'json'
    const blob = new Blob([content], { type: kind === 'markdown' ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `节奏模板-${profile.title.replace(/[\\/:*?"<>|]/g, '_')}.${extension}`
    link.click()
    URL.revokeObjectURL(url)
  }

  async function handleSave(profile: RhythmProfile) {
    try {
      await saveRhythmProfile(profile)
      setStatus(`已把「${profile.title}」的节奏画像存入节奏库。`)
    } catch (error) {
      setStatus(`存入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return (
    <section className="markdown-preview">
      <div className="markdown-preview-panel rhythm-panel">
        <div className="markdown-preview-header">
          <strong>节奏库</strong>
          <div>
            <button onClick={onClose}>关闭</button>
          </div>
        </div>
        <p className="ai-import-note">
          这里把项目库里已完成 AI 分析的电影提炼成「节奏画像」：段落时长、高潮位置、节拍密度、结构节点间隔、头尾强度差。
          可以横向对比多部片的节奏，也可以导出「节奏模板」给剪映剪辑风格当输入。数据只读聚合，不会改动你的项目。
        </p>
        {status ? <p className="ai-import-note">{status}</p> : null}
        {loading ? (
          <p className="ai-import-note">正在读取项目库...</p>
        ) : profiles.length ? (
          <div className="rhythm-table-wrap">
            <table className="rhythm-table">
              <thead>
                <tr>
                  <th>片名</th>
                  <th>片长</th>
                  <th>段落数</th>
                  <th>平均段长</th>
                  <th>高潮位置</th>
                  <th>节拍密度(10min)</th>
                  <th>节点间隔</th>
                  <th>头尾强度差</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {profiles.map((profile) => (
                  <tr key={profile.projectId}>
                    <td>{profile.title}</td>
                    <td>{Math.round(profile.duration / 60)} 分钟</td>
                    <td>{profile.segmentCount}</td>
                    <td>{Math.round(profile.avgSegmentSeconds)} 秒</td>
                    <td>
                      {profile.climaxPositionRatio !== null
                        ? `${Math.round(profile.climaxPositionRatio * 100)}%`
                        : '—'}
                    </td>
                    <td>
                      {profile.beatDensityPerTenMinutes !== null
                        ? profile.beatDensityPerTenMinutes.toFixed(1)
                        : '—'}
                    </td>
                    <td>
                      {profile.keyNodeAvgGapSeconds !== null
                        ? `${Math.round(profile.keyNodeAvgGapSeconds)} 秒`
                        : '—'}
                    </td>
                    <td>{formatDelta(profile.headTailIntensityDelta)}</td>
                    <td>
                      <button onClick={() => void handleSave(profile)}>存入节奏库</button>
                      <button onClick={() => download(profile, 'markdown')}>导出 MD</button>
                      <button onClick={() => download(profile, 'json')}>导出 JSON</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="ai-import-note">项目库里还没有带 AI 分段的电影。先完成一次 AI 分析导入，节奏画像就会出现在这里。</p>
        )}
        <SavedRhythmList onNotify={setStatus} />
      </div>
    </section>
  )
}

// 已存入节奏库的画像列表(独立小库,项目被删也不丢对比数据)
function SavedRhythmList({ onNotify }: { onNotify: (message: string) => void }) {
  const [saved, setSaved] = useState<RhythmProfile[]>([])

  useEffect(() => {
    let cancelled = false
    void listRhythmProfiles()
      .then((profiles) => {
        if (!cancelled) setSaved(profiles)
      })
      .catch(() => {
        /* 打不开节奏库就当空列表,不影响上面的对比表 */
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (!saved.length) return null
  return (
    <div className="rhythm-saved">
      <strong>已存入节奏库（{saved.length} 部）</strong>
      <ul>
        {saved.map((profile) => (
          <li key={profile.projectId}>
            <span>
              {profile.title} · {profile.segmentCount} 段 · 平均 {Math.round(profile.avgSegmentSeconds)} 秒 ·{' '}
              {new Date(profile.generatedAt).toLocaleString()}
            </span>
            <span>
              <button onClick={() => onNotify(rhythmProfileToMarkdown(profile))}>查看模板</button>
              <button onClick={() => void handleRemove(profile, onNotify)}>移除</button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

async function handleRemove(profile: RhythmProfile, onNotify: (message: string) => void) {
  try {
    await deleteRhythmProfile(profile.projectId)
    onNotify(`已从节奏库移除「${profile.title}」。`)
  } catch (error) {
    onNotify(`移除失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

// 保持 Project 类型引用,面板本身通过 projectStore 读数据
export type { Project }
