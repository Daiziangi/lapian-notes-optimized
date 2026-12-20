# 优化版改动说明（CHANGES-OPTIMIZED）

本文件记录在原版基础上做的 10 项定向改造。所有改动保持 TypeScript 编译通过、现有测试全部通过、i18n 审计通过。

## 1. 抽帧支持场景检测模式

**改动文件**
- `transcode-server-plugin.ts`：新增 `POST /api/scene-detect?filename=..&size=..&scene=0.3` 端点。用 ffmpeg `select='gt(scene,阈值)',showinfo` 扫全片切点，从 stderr 的 `pts_time:` 提取切点秒数列表返回 `{ cuts: number[] }`。结果按「文件名+大小+阈值」md5 缓存（`*-scenes.json`），失败结论也缓存（`*-scenes.none`），ffmpeg 不可用或扫描失败返回空列表。
- `src/lib/videoFrames.ts`：新增 `detectSceneCuts(source, signal)`（调上述接口，任何失败返回 null）与 `buildSceneSampleTimes(cuts, duration)`（每个切点及其后 1 秒各一帧，0 秒兜底，0.05 秒去重）。`extractVideoFrames` 增加第 5 个可选参数 `options?: ExtractOptions`（`{ sceneDetection?: boolean }`），不传时行为与原版完全一致。
- `src/App.tsx`：新增「抽帧用场景检测」勾选框，勾选后 `startExtractFrames` 把 `sceneDetection: true` 传入抽帧流程。

**行为变化**：默认仍是固定 1 秒间隔抽帧。勾选场景检测后优先调 `/api/scene-detect` 拿切点、在切点及切点后 1 秒各抽一帧；接口不可用（在线试用版、ffmpeg 缺失、网络错误）自动回退固定间隔抽帧，不中断流程。

**回退方式**：不勾选「抽帧用场景检测」即为原行为；如需彻底移除，把 `videoFrames.ts` 中 `options?.sceneDetection` 分支删掉即可，调用端签名向后兼容。

## 2. AI 分析包默认改拼图优先

**改动文件**
- `src/lib/framePackage.ts`：`exportAiAnalysisPackage` 增加第三参数 `options?: AiAnalysisPackageOptions`（`contactSheets` / `includeFullFrames`）。传入 `contactSheets` 时 ZIP 放 `sheets/画面速览-NN.jpg`（复用 `domesticAiPackage.ts` 的拼图逻辑，每格左上角带时间码）并使用 `buildAiPrompt` 的 looseSheets 分支；`includeFullFrames: true` 才额外装 `frames/` 目录。`buildAiReadme` 相应说明包内文件构成。
- `src/App.tsx`：`handleGenerateAiPackage` 与 `autoPrepareAnalysisPackage` 先 `buildContactSheets` 再导出包；新增「AI 分析包附带全量帧图」勾选框（默认不勾 = 只放拼图）。

**行为变化**：ZIP 默认只含拼图 + 字幕 + 说明文件，体积大幅缩小、AI 更容易读完；全量帧图变为可选。调用不传 options 时保持旧行为（全量帧图），`tests/` 兼容。

**回退方式**：勾选「AI 分析包附带全量帧图」即恢复接近原版（拼图仍会生成）；如需完全还原，把 App.tsx 两处调用改为 `exportAiAnalysisPackage(sourceProject, locale)` 即可。

## 3. AI 直连分块

**改动文件**
- `src/lib/directAi.ts`：新增 `DIRECT_AI_WINDOW_SECONDS = 1800`、`buildDirectAiWindows(project, locale, sheets?)`（片长 ≤30 分钟时返回单窗口，行为与原 `buildDirectAiMessages` 一致；长片按 30 分钟时间窗口拆分，拼图只挂第一个窗口，字幕按窗口过滤）、`runDirectAiAnalysisChunked(config, project, windows, locale, signal?, onProgress?)`（逐窗口调用，网络错误 `DirectAiNetworkError` 最多重试 2 次，业务错误不重试；合并规则：segments 按窗口顺序拼接、audienceCurvePoints 拼接、macroAnalysis 取最后一块、storyLines 取第一块，输出 `aiImport` 可直接导入的 JSON）。fetch 网络异常打上 `DirectAiNetworkError` 标记。
- `src/App.tsx`：`handleRunDirectAi` 改用分块流程，长片时状态栏显示「第 N/M 段」进度。

**行为变化**：短片（≤30 分钟）一次请求，与原版等价；长片自动分段发送后合并，避免超上下文。单窗口解析失败时退回原始文本（与原版一致），多块缺块则报错提示重试。

**回退方式**：逻辑全部在新增函数中，旧 `buildDirectAiMessages` / `runDirectAiAnalysis` 未删除；把 App.tsx 调用换回这两个函数即回退。

## 4. API key 会话内保存

**改动文件**
- `src/lib/directAi.ts`：`DirectAiConfig` 新增 `rememberKey?: boolean`；`saveDirectAiConfig` 默认只写 sessionStorage，勾选记住才同时写 localStorage（取消勾选立刻清掉 localStorage 残留）；`loadDirectAiConfig` 优先读 sessionStorage，会话结束后回落 localStorage。
- `src/components/DirectAiModal.tsx`：新增「在这台电脑上记住 key」勾选框与说明文案。

**行为变化**：API key 默认只保存在当前标签页会话（关闭标签页即清空），明确勾选后才落 localStorage。旧版写入的 localStorage 数据在勾选记住前仍可读出（向后兼容），一旦取消勾选即被清除。

**回退方式**：把 `saveDirectAiConfig` 改回只写 localStorage、modal 去掉勾选框即可。

## 5. 抽帧间隔用户自定义

**改动文件**
- `src/App.tsx`：
  - 移除了 AI 分析包 / 国内大模型材料 / AI 直连三处流程里「`frameInterval !== 1` 就强制按 1 秒重建抽帧」的逻辑（原 385/420/460 行附近）。现在只有完全没有截图时才补抽，抽帧一律跟随用户当前选择（沿用 project.json 已有的 `frameInterval` 字段）。
  - 选项区新增「抽帧间隔」选择：预设 1/2/3 秒 + 自定义输入（1–10 秒，自动取整并钳制范围），旁边有「按此间隔重新抽帧」按钮（任务进行中或未导入影片时禁用）和提示「间隔越大包越小，AI 识别越粗；改间隔后要重新抽帧才生效」。

**行为变化**：AI 分析包、画面拼图、直连分析都使用用户所选间隔的帧，不再悄悄重建为 1 秒；初次导入影片仍默认 1 秒（预设默认值）。

**回退方式**：把三处条件改回 `!frames.length || frameInterval !== 1` 并恢复 `frameInterval: 1` 重建调用即可。

## 6. 手动「ZIP → 网页版 AI → 导回 JSON」主流程保留并优化

手动 ZIP 流程没有被直连/拼图新流程替代，仍是工具栏的「生成 AI 分析包」与「导入 AI 结果」入口，本项只做体验优化：

**改动文件**
- `src/App.tsx`：
  - (a) 导出 ZIP 后自动复制开场白的提示改为明确的 `✅ 已自动复制开场白指令到剪贴板：先粘贴指令，再上传 ZIP…`（`announceAiPackageResult`），复制失败时给出手动附言文案，均显示在状态栏。
  - (b) 导入 AI 结果窗口支持把 JSON 文件直接拖进面板：新增共享入口 `ingestAiResultFile(file)`（文件选择与拖拽走同一逻辑），拖入后填入预览并打开导入窗口。拖拽实现代价低（面板仅加 `onDragOver`/`onDrop` 两个处理器），未降级为粘贴框增强；粘贴框仍保留为备用入口。
  - (c) 导入预览的警告改为醒目警告块 `⚠️` 列表（新增 `.ai-import-warnings` 样式，独立成行、左侧橙色粗边框）：unknownTypeCount、needsTimeline，并新增「N 个分段缺少起止时间」警告。
- `src/lib/aiImport.ts`：`AiImportPreview` 新增 `incompleteSegmentCount` 字段，新增 `countIncompleteSegments`（统计缺 startTime/endTime 的分段），两个预览分支都会填充。
- `src/App.css`：新增 `.ai-import-warnings` 样式块。

**行为变化**：导出包后能明确看到「开场白已复制」的确认；JSON 可拖拽导入；预览阶段就能看到分段缺字段/type 不可识别等会丢失数据的警告，而不必导入后才发现。

**回退方式**：拖拽只是新增属性，删掉 `onDragOver`/`onDrop` 即回退；`incompleteSegmentCount` 为可选字段，删掉警告块与字段即回退。

## 7. 本地预分段（零网络粗分段）

**改动文件**
- 新增 `src/lib/preSegment.ts`：纯前端启发式分段，零网络。切点来源：① 对白静默 gap≥25s（切点取 gap 中点）；② 片头片尾静默（>15s）；③ 字幕密度骤变（60 秒滑窗从≥3 条掉到 0，且交界附近 10 秒内无字幕）。切点间距过滤 60 秒；候选不足时按片长均匀补切到 8 段，过多时压缩到 20 段。标题「片段N 00:00-12:30」、confidence 固定 0.2。
- `src/lib/framePackage.ts`：`buildAiPrompt` 新增可选第 5 参 `preSegments`，prompt.md 末尾附「参考分段（仅供参考可自由调整）」；`AiAnalysisPackageOptions` 新增 `preSegments`。
- `src/lib/directAi.ts`：直连单窗口与分块窗口的 prompt 都附带参考分段（分块模式下每个窗口带全片参考切分）。
- `src/App.tsx`：AI 包两条导出链路自动附带预分段；选项区新增「直接用本地粗分段先建时间轴」按钮——把预分段落到最近的帧上（type=推进、aiGenerated=true、confidence 0.2），AI 结果导入后覆盖；有已有分段时先确认。
- 新增 `tests/lib/pre-segment.test.mjs`：切点逻辑单测（静默 gap、片头片尾、8-20 段上下限与补切、标题/confidence、空输入、落帧映射）。

**行为变化**：AI 分析时 AI 会收到一条可参考的粗切分；用户也可以不等 AI 先铺临时时间轴。

**回退方式**：删掉 `preSegment.ts` 与调用点的 `preSegments` 参数即可；prompt 附带是可选参数，不影响既有调用。

## 8. File System Access API 持久化影片句柄

**结论：原版代码已完整实现本项，本次核对后未做改动。**
- `src/lib/videoHandleStore.ts`：`showOpenFilePicker` 选片时把 `FileSystemFileHandle` 存 IndexedDB（key=视频文件名+大小），刷新后从 IndexedDB 取回。
- `src/hooks/useVideoPlayback.ts`：项目恢复时自动从 IndexedDB 找匹配句柄，`queryPermission({mode:'read'})` 为 granted 时直接免重选加载；非 granted 时保留「重新关联视频」入口，用户点击后再走 requestPermission/重选；拿不到句柄或 API 不支持时静默回退 `<input type=file>` 旧路径。

**回退方式**：删除 `videoHandleStore.ts` 并让 `useVideoPlayback` 直接走 input 选择即可（现无改动，无需回退）。

## 9. AI 包大小预估

**改动文件**
- `src/lib/framePackage.ts`：新增 `estimateAiPackageSize(project, includeFullFrames)`（帧图按 32KB/帧即 25-40KB 中值，拼图约 200KB/张，拼图张数复用 buildContactSheets 切分规则估算）与 `AI_PACKAGE_SIZE_WARN_BYTES = 80MB`。
- `src/App.tsx`：选项区实时显示「预计 AI 包 ~N 张图 / ~X MB」；预估超过 80MB 时显示醒目警告并提供快捷切换按钮（一键切拼图模式 / 改用 3 秒间隔）。纯计算，不发请求。

**行为变化**：导出前就能看到包体积，超 80MB 会被提醒（部分网页版 AI 上传会失败）。

**回退方式**：删掉预估显示行与 `estimateAiPackageSize` 导出即可，导出流程本身不受影响。

## 10. 节奏库（多片对比 / 节奏模板）

**改动文件**
- 新增 `src/lib/rhythmProfile.ts`：把已完成 AI 分析的项目提炼成「节奏画像」——段落时长（平均/中位/最长/最短）、type 序列与分布、高潮位置占比（高潮段中点，缺高潮时取曲线强度最高点）、节拍密度（曲线点/10 分钟）、pivot/key 结构节点平均间隔、观众曲线峰谷（peak/low 或局部极值）平均间隔、前三段 vs 后三段强度差。只读聚合，不改 projectStore schema。含独立的 IndexedDB 小库（`lapian-notes-rhythm-store`）持久化画像，以及 `rhythmProfileToJson` / `rhythmProfileToMarkdown`（可直接作为剪映剪辑风格 skill 的输入）。
- 新增 `src/components/RhythmLibraryPanel.tsx`：节奏库页签面板——读取项目库（listLibraryProjects + loadLibraryProject），展示多部片对比表（片名/片长/段落数/平均段长/高潮位置/节拍密度/节点间隔/头尾强度差），每行可「存入节奏库」「导出 MD」「导出 JSON」；下方列已存入的画像。
- `src/App.tsx`：选项区新增「打开节奏库」按钮，渲染面板覆盖层。
- `src/App.css`：节奏库表格与已存列表样式。
- 新增 `tests/lib/rhythm-profile.test.mjs`：画像聚合（高潮位置、头尾强度差、空数据返回 null）与模板导出（JSON/Markdown 关键字段）。

**行为变化**：多部片的节奏可以横向对比，单部片的节奏模板可导出复用。

**回退方式**：删掉面板按钮与渲染即可；rhythmProfile.ts 是独立新模块，不与现有数据耦合。

## 验证

- `tsc --noEmit`：通过。
- `node scripts/run-tests.mjs`：74/74 通过（含新增的 pre-segment 与 rhythm-profile 单测）。
- `node scripts/audit-i18n.mjs`：通过（951 条目录项）。
- `eslint`：0 错误。
- `vite build`：成功。

- `tsc --noEmit`：通过。
- `node scripts/run-tests.mjs`：74/74 通过（含新增的 pre-segment 与 rhythm-profile 单测；第 1-6 项阶段的 62 项旧测试全部保持通过，含按新可选参数放宽的 `tests/i18n/app-locale-integration.test.ts` 正则，locale 仍必须是第二实参）。
- `node scripts/audit-i18n.mjs`：通过（951 条目录项，占位符一致性校验通过）。
- `eslint`（改动文件）：0 问题。
- `vite build`：成功。
- `/api/scene-detect` 的 ffmpeg 命令已在带硬切测试片上实测，`pts_time` 解析正确。
