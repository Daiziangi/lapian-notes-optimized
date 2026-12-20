import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'

// 节奏画像只读聚合:数据算错了,对比表和节奏模板就全错。
// 这里固化住高潮位置、头尾强度差、峰谷间隔、模板导出这几条主路径。

async function loadModule() {
  const server = await createServer({ root: process.cwd(), logLevel: 'silent', server: { middlewareMode: true } })
  return { server, module: await server.ssrLoadModule('/src/lib/rhythmProfile.ts') }
}

function makeProject() {
  const curve = [0, 300, 600, 900, 1200, 1500, 1800].map((time, index) => ({
    time,
    intensity: [20, 45, 30, 80, 50, 90, 60][index],
    importance: index === 3 || index === 5 ? 'key' : undefined,
  }))
  const segments = Array.from({ length: 10 }, (_, index) => ({
    id: `s${index}`,
    startFrameId: `f${index}`,
    endFrameId: `f${index + 1}`,
    startTime: index * 180,
    endTime: (index + 1) * 180,
    type: index === 6 ? '高潮' : (index % 2 ? '冲突' : '推进'),
    title: `片段${index + 1}`,
    color: '#888',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }))
  return {
    id: 'p1',
    projectTitle: '测试片',
    filmTitle: '测试片',
    sourceVideoName: 'test.mp4',
    duration: 1800,
    frameInterval: 1,
    frames: [],
    subtitles: [],
    segments,
    audienceCurvePoints: curve,
    storyLines: [],
    deepDives: [],
    updatedAt: new Date().toISOString(),
  }
}

test('节奏画像:高潮位置取高潮段中点占比', async () => {
  const { server, module } = await loadModule()
  try {
    const profile = module.buildRhythmProfile(makeProject())
    assert.ok(profile)
    // 高潮段 1080-1260,中点 1170 / 1800 = 0.65
    assert.ok(Math.abs(profile.climaxPositionRatio - 0.65) < 0.001, `实际 ${profile.climaxPositionRatio}`)
    assert.equal(profile.segmentCount, 10)
    assert.equal(profile.avgSegmentSeconds, 180)
    assert.equal(profile.medianSegmentSeconds, 180)
  } finally {
    await server.close()
  }
})

test('节奏画像:头尾强度差为尾强(正数)', async () => {
  const { server, module } = await loadModule()
  try {
    const profile = module.buildRhythmProfile(makeProject())
    // 前 3 段中点 90/270/450 → 强度约 20/45/30;后 3 段中点 1350/1530/1710 → 50/90/60
    assert.ok(profile.headTailIntensityDelta !== null)
    assert.ok(profile.headTailIntensityDelta > 0, `实际 ${profile.headTailIntensityDelta}`)
    assert.ok(profile.keyNodeAvgGapSeconds !== null)
    assert.ok(profile.beatDensityPerTenMinutes !== null)
  } finally {
    await server.close()
  }
})

test('节奏画像:没有曲线和分段时返回 null', async () => {
  const { server, module } = await loadModule()
  try {
    const project = makeProject()
    project.segments = []
    project.audienceCurvePoints = []
    assert.equal(module.buildRhythmProfile(project), null)
  } finally {
    await server.close()
  }
})

test('节奏模板:JSON 与 Markdown 都能导出且带关键指标', async () => {
  const { server, module } = await loadModule()
  try {
    const profile = module.buildRhythmProfile(makeProject())
    const json = JSON.parse(module.rhythmProfileToJson(profile))
    assert.equal(json.movie, '测试片')
    assert.equal(json.durationMinutes, 30)
    assert.equal(json.segmentCount, 10)
    assert.equal(json.typeSequence.length, 10)
    const markdown = module.rhythmProfileToMarkdown(profile)
    assert.ok(markdown.includes('# 节奏模板：测试片'))
    assert.ok(markdown.includes('高潮位置'))
    assert.ok(markdown.includes('段落类型序列'))
    assert.ok(markdown.includes('冲突'))
  } finally {
    await server.close()
  }
})
