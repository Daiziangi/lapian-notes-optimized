import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'

// 本地预分段是纯启发式,没有 AI 兜底,切点逻辑错了用户会拿到一条离谱的时间轴。
// 这里固化住:静默 gap 切点、片头片尾静默、密度骤变、8-20 段上下限、标题格式、confidence 0.2。

async function loadModule() {
  const server = await createServer({ root: process.cwd(), logLevel: 'silent', server: { middlewareMode: true } })
  return { server, module: await server.ssrLoadModule('/src/lib/preSegment.ts') }
}

function makeSubtitles(spans) {
  return spans.map(([startTime, endTime]) => ({ startTime, endTime, text: '台词' }))
}

test('对白静默 gap ≥ 25 秒会产生切点', async () => {
  const { server, module } = await loadModule()
  try {
    // 三段对白,中间静默 40 秒
    const subtitles = makeSubtitles([
      [10, 20],
      [60, 70],
      [110, 120],
    ])
    const cuts = module.findPreSegmentCuts(subtitles, 150)
    assert.ok(cuts.length >= 1, '至少有一个静默切点')
    // gap 中点 = (20+60)/2 = 40
    assert.ok(cuts.some((cut) => Math.abs(cut - 40) < 0.01), `切点应包含 40,实际 ${cuts}`)
  } finally {
    await server.close()
  }
})

test('片头片尾静默会被识别为切点', async () => {
  const { server, module } = await loadModule()
  try {
    // 片头静默 20 秒,片尾静默 20 秒,两处间距远大于最小切点间距
    const subtitles = makeSubtitles([[20, 30], [40, 50], [180, 190]])
    const cuts = module.findPreSegmentCuts(subtitles, 210)
    assert.ok(cuts.includes(20), '片头静默切点应在 20 秒')
    assert.ok(cuts.includes(190), '片尾静默切点应在最后一句字幕结束处')
  } finally {
    await server.close()
  }
})

test('候选切点不足以切 8 段时按片长均匀补切', async () => {
  const { server, module } = await loadModule()
  try {
    const preSegments = module.buildPreSegments(makeSubtitles([[5, 10], [15, 20]]), 1200)
    assert.ok(preSegments.length >= 8, `应至少 8 段,实际 ${preSegments.length}`)
    assert.ok(preSegments.length <= 20)
    // 补切后的段应首尾相接、覆盖全片
    assert.equal(preSegments[0].startTime, 0)
    assert.equal(preSegments[preSegments.length - 1].endTime, 1200)
    for (let i = 1; i < preSegments.length; i += 1) {
      assert.equal(preSegments[i].startTime, preSegments[i - 1].endTime)
    }
  } finally {
    await server.close()
  }
})

test('切点过多时压缩到最多 20 段', async () => {
  const { server, module } = await loadModule()
  try {
    // 2 小时片,每 2 分钟一次 30 秒静默 → 大量候选切点
    const spans = []
    let time = 0
    while (time < 7000) {
      spans.push([time, time + 20])
      time += 120
    }
    const preSegments = module.buildPreSegments(makeSubtitles(spans), 7200)
    assert.ok(preSegments.length <= 20, `应最多 20 段,实际 ${preSegments.length}`)
    assert.ok(preSegments.length >= 8)
  } finally {
    await server.close()
  }
})

test('预分段标题与 confidence 固定为 0.2', async () => {
  const { server, module } = await loadModule()
  try {
    const preSegments = module.buildPreSegments([], 1800)
    assert.equal(preSegments[0].confidence, 0.2)
    assert.match(preSegments[0].title, /^片段1 00:00:00-/)
    // 标题里要带起止时间码
    assert.ok(preSegments[0].title.includes('-'))
  } finally {
    await server.close()
  }
})

test('没有时长或没有字幕且时长为 0 时不产出分段', async () => {
  const { server, module } = await loadModule()
  try {
    assert.deepEqual(module.buildPreSegments([], 0), [])
    assert.deepEqual(module.buildPreSegments(makeSubtitles([[0, 10]]), 0), [])
  } finally {
    await server.close()
  }
})

test('参考分段文本带「仅供参考可自由调整」声明', async () => {
  const { server, module } = await loadModule()
  try {
    const text = module.buildPreSegmentReferenceText(module.buildPreSegments([], 1800))
    assert.ok(text.includes('参考分段'))
    assert.ok(text.includes('仅供参考可自由调整'))
    assert.ok(text.includes('片段1'))
  } finally {
    await server.close()
  }
})

test('preSegmentsToProjectSegments 把预分段落到最近的帧上', async () => {
  const loader = await loadModule()
  const typesServer = await createServer({ root: process.cwd(), logLevel: 'silent', server: { middlewareMode: true } })
  const types = await typesServer.ssrLoadModule('/src/types.ts')
  const preSegment = loader.module
  try {
    const frames = Array.from({ length: 121 }, (_, index) => ({
      id: `f${index}`,
      time: index,
      src: `data:image/jpeg;base64,${index}`,
    }))
    const project = {
      id: 'p1',
      projectTitle: '测试',
      filmTitle: '测试',
      sourceVideoName: 'test.mp4',
      duration: 120,
      frameInterval: 1,
      frames,
      subtitles: [],
      segments: [],
      audienceCurvePoints: [],
      storyLines: [],
      deepDives: [],
      updatedAt: new Date().toISOString(),
    }
    const preSegments = preSegment.buildPreSegments([], 120)
    const segments = preSegment.preSegmentsToProjectSegments(project, preSegments)
    assert.ok(segments.length >= 8)
    assert.equal(segments[0].type, '推进')
    assert.equal(segments[0].confidence, 0.2)
    assert.equal(segments[0].aiGenerated, true)
    // 起止帧都应落在真实帧 id 上
    assert.ok(frames.some((frame) => frame.id === segments[0].startFrameId))
    assert.ok(frames.some((frame) => frame.id === segments[0].endFrameId))
    // 铺出来的分段类型必须在 types 的分段枚举里,保证 aiImport 能正常处理
    assert.ok(types.segmentTypes.includes(segments[0].type))
  } finally {
    await loader.server.close()
    await typesServer.close()
  }
})
