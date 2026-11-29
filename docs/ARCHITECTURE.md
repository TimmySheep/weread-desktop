# 架构说明 · 微信读书导出

## 1. 为什么是 Canvas 钩子

微信读书网页版的正文不是 DOM 文本：阅读器开两块 `<canvas>`（左栏 / 右栏），逐字调用
`CanvasRenderingContext2D.fillText` 把整章画上去。所以：

- `document.querySelector` / 复制粘贴都拿不到整章文本；
- DOM 里的 `.readerChapterContent` 只有空壳节点；
- 滚动模式是虚拟滚动，分片渲染，滚动抓 innerText 会漏字。

上游 Python 工具的结论（并被本项目沿用）：**切到双栏翻页模式 + 拦截 `fillText`** 最稳。

### 为什么不用 `Network.setRequestInterception`

`~/weread-exporter`（drunkdream 版）用 pyppeteer 的 `Page.setRequestInterception` +
`Network.setRequestInterception` 抓正文接口，这两个方法在 Chrome 158 已被移除，
该工具不可用。这里改用稳定 API：

```js
win.webContents.debugger.attach('1.3');
await win.webContents.debugger.sendCommand('Page.enable');
await win.webContents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: HOOK });
```

`addScriptToEvaluateOnNewDocument` 在每个新文档创建**之前**执行，所以 SPA 路由切换、
刷新、章节内跳转后钩子都还在。若 debugger 被占用（例如用户开了 DevTools），
退化为 `executeJavaScript` + `dom-ready` / `did-navigate-in-page` 重注入，并提示用户。

## 2. 数据流

```
┌────────────────────────────┐
│ UI 窗口 (renderer)          │  IPC: export:start / export:stop / app:openOutput
│  输入书链 → 开始导出         │◄──────── export:progress / export:log ────────┐
└───────────┬────────────────┘                                               │
            │ ipcMain.handle('export:start')                                 │
            ▼                                                                │
┌────────────────────────────────────────────────────────────────────────┐  │
│ main.js                                                                 │  │
│  1. createReaderWindow(bookId)  ── partition: persist:weread            │  │
│  2. attachHook(): debugger.attach + addScriptToEvaluateOnNewDocument    │  │
│  3. waitForLogin(): 轮询 cookie wr_vid + wr_skey/wr_rt（≤300s）         │  │
│  4. ensureDoubleColumn(): 点 .readerControls_item.isNormalReader        │  │
│  5. readBookMeta(): __INITIAL_STATE__.reader.bookInfo                   │  │
│  6. readCatalog(): .readerCatalog_list_item → 章节标题数组              │  │
└───────────┬────────────────────────────────────────────────────────────┘  │
            │                                                                 │
            ▼                                                                 │
┌──────────────────────────┐   frame = {chars, images}                       │
│ collector.collect()      │◄───────────────────────────┐                    │
│  turnPage → waitStable   │                            │                    │
│  → drainChars → 交给      │                            │                    │
│  assembler.pushFrame()   │                            │                    │
└───────────┬──────────────┘                            │                    │
            │                                            │                    │
            ▼                                            │                    │
┌──────────────────────────┐    driver 适配层            │                    │
│ assembler (逐页状态机)    │   waitStable  → executeJS  __wr_count()          │
│  splitPages → pageLines  │   drainChars  → executeJS  __wr_drain()          │
│  → matchCatalogTitle     │   getImages   → executeJS  IMAGES_SNIPPET        │
│  → 关闭章节 → markdown    │   turnPage    → sendInputEvent keyDown 'Right'  │
└───────────┬──────────────┘                                                │
            │ chapter {title, markdown, images}                             │
            ▼                                                               │
┌──────────────────────────┐   chapters/0001.md, raw/chap_0001.json           │
│ book.js 落盘(断点保护)    │   raw/page_0001.json                            │
└───────────┬──────────────┘                                               │
            ▼                                                              │
┌──────────────────────────┐   images/*, cover.jpg   (Referer: weread)      │
│ images.js 下载            │                                               │
└───────────┬──────────────┘                                               │
            ▼                                                              │
┌──────────────────────────┐                                               │
│ epub.js (JSZip)          │  → <书名>.epub + <书名>.md  → export:progress │
└──────────────────────────┘                                               │
```

## 2.1 编排层 `src/core/pipeline.js`

主进程只做「窗口 + 登录 + 注入 + 翻页」四件事，其余全部在 `runExportJob()` 里，
它接受一个 reader adapter：

```js
{ readMeta(), readCatalog(), jumpTo(title), driver }
```

`main.js` 提供真实实现（BrowserWindow + executeJavaScript + sendInputEvent），
测试提供回放绘制日志的假实现。这样「目录 → 续传判断 → 逐页循环 → 章节落盘 →
配图 → EPUB → 统计」整条任务链都能在没有登录、没有窗口的情况下被断言，
Electron 层只剩下不涉及业务判断的胶水。

## 3. 解析管线（`src/core/parser.js`）

一条 `fillText` 记录是 `{t, x, y, f, side, seq}`：

| 字段 | 含义 |
| --- | --- |
| `t` | 绘制的那段文字（通常 1 个字） |
| `x` / `y` | 画布坐标 |
| `f` | `ctx.font`，例如 `17px "PingFang SC"` |
| `side` | 0 = 左栏画布，1 = 右栏画布（看 `style` 里有 `right:`） |
| `seq` | 整块 `clearRect` 计数，翻页 +1 |

1. **`splitPages`**：按 `(seq, side)` 切栏；同一栏内 `y` 突然回跳 80px 以上也切一刀
   （画布被复用重画）。同时丢掉 `abcdefg` 之类的字体测量字符串。
2. **`pageLines`**：按 `round(y/3)*3` 聚行，行内按 `x` 排序拼接；取该行占比最高的
   `font` 定类：`≥24.5px → title`、`≥21px → yw`（引文/侧栏）、含 `bold → fang`、否则 `js`。
   相邻同字号 title 行合并（跨行标题）。
3. **`matchCatalogTitle`**：拿官方目录做**最高优先级**的章节判定。
   - 整行等于目录项 → 新章节；
   - 行以目录项开头且只多 4 字以内 → 新章节；
   - 行以目录项开头（≥3 字）→ 逐字剥离标题，剩余部分作为本章首段
     （解决「第2章 般若品次日，韦使君请益…」这种标题与正文粘连）。
4. **`renderChapterMarkdown`**：`js` 段在没有句末标点（`。！？；：…`）时与下一行合并——
   这是修复「画布折行把一句话拆成两段」的关键；`yw` 段合并成引用块；`fang` 段逐行加粗。
5. **`refineChapterText`**：移植上游 `refine_chapter_text`，再把「段落—插图—段落」
   重新接回去，避免插图把一句话截断。
6. **`markdownToHtml`**：转成 XHTML（转义、引文卡片、小标题）。

## 4. 翻页与节奏（`collector.js`）

- 翻页：`webContents.sendInputEvent({type:'keyDown', keyCode:'PageDown'})`。
  上游用的是 `ArrowRight`，但**实测当前阅读器构建只响应 PageDown / PageUp**：
  `scripts/turn-probe.js` 在同一页面上依次试了 ArrowRight、鼠标点击 + ArrowRight、
  合成 KeyboardEvent、PageDown、点「下一页」，只有 PageDown 让 `__wr_count()` 从 0 变为 531。
  因此默认发 PageDown，连续 4 页抓不到新内容时自动切到 ArrowRight（兼容旧构建），
  切换会写进日志。`scripts/turn-sequence-probe.js` 可复核「一次按键 = 正好一屏」。
- 翻页后先等 0.9 秒再采样：阅读器切栏有动画，立刻采样会拿到半张页面。随后要求
  `__wr_count()` 连续 3 次采样不变才算稳定。
- 每页先等 `__wr_count()` 稳定（连续 2 个采样不变，最多 2.5s），再 `__wr_drain()` 取空。
- 停止条件：
  - 连续 8 页没有新内容 → `no-more-content`；
  - 已经抓到目录最后一项，再多读 4 页 → `last-chapter-done`；
  - 用户点「停止」→ `cancelled`（已抓到的章节照样导出）。
- 节奏三档：稳妥 3.5–6s/页、标准 1.7–2.6s/页、快速 1.1–1.7s/页。

## 5. 断点与去重

- 每完成一章立刻写 `chapters/NNNN.md` + `raw/chap_NNNN.json`；每页写 `raw/page_NNNN.json`。
- 重跑同一本书：读 `chapters/` 得到已完成章节 → 在目录里定位最后一章 → 从下一项继续。
- 页级去重：整页文本做 `norm()` 后哈希，重复页（阅读器重绘）直接跳过。
- 行级去重：与上一块内容完全相同的连续行不重复入块。

## 5.1 登录态与会话

```
persist:weread  ──┬─ cookies (wr_vid / wr_skey / wr_rt)
                  └─ Local Storage / leveldb
        │
        ├─ 启动：getLoginState() 读 wr_vid → UI 徽标「已登录 · 昵称」
        │        昵称优先取 /web/user/info，失败则用 wr_name cookie
        ├─ 登录：openLoginWindow() 打开 weread.qq.com，每 1.5s 轮询 wr_vid，
        │        命中即关窗 + 广播 login:state
        ├─ 退出：逐个 cookies.remove + clearStorageData + clearCache
        └─ 迁移：packLoginState() / unpackLoginState()
                 zip{ storage/**, cookies.json, README.txt }
                 storage 目录只在同一台机器可解密（Chromium 用 Keychain 派生密钥），
                 所以额外写入 cookies.json，导入时用 cookies.set() 重放。
```

导出流程先过登录闸门：已登录直接开阅读窗口；未登录弹扫码窗，超时抛「未登录」而不是静默失败。

## 6. EPUB 产物（`epub.js`）

```
mimetype                       # 必须是第一个条目且 STORE 不压缩
META-INF/container.xml
OEBPS/content.opf              # EPUB 3 package，dc:title/creator/language/identifier
OEBPS/nav.xhtml                # EPUB 3 目录（可见 TOC + landmarks）
OEBPS/toc.ncx                  # EPUB 2 兼容目录
OEBPS/style/main.css           # 宋体正文 + 楷体引文
OEBPS/text/titlepage.xhtml     # 书名/作者/简介
OEBPS/text/cover.xhtml
OEBPS/text/chap_0001.xhtml …   # 每章一个
OEBPS/images/*
```

`mimetype` 的存储方式在测试里直接读 zip 本地文件头校验（偏移 8 的压缩方法必须为 0），
不依赖任何库的默认行为。

### 封面（阅读器显示的四要素）

移植自 `~/.weread-assets/add_cover.py` 的修复经验（该脚本修好的 EPUB 已在 Calibre 中验证）。

1. **封面来源必须校验**（`src/core/cover.js`）。`bookInfo.cover` 实测会返回另一本书的封面
   （短视频那本返回的是 23027232 的书封）。规则：
   - 只接受页面 DOM 里真实出现的封面图（`img.wr_bookCover_img`、`og:image`）；
   - 且必须与本书绑定：URL 含 bookId，或图片所在 5 层祖先面板的文字含本书标题；
   - `bookInfo.cover` 只有当它与 DOM 里的某个 URL 完全一致时才采用；
   - 全部不通过 → 不写封面 + 日志告警（宁缺勿错）。
2. 尺寸：`s_` / `t1_` / `t5_` / `t6_` 前缀统一换成 `t9_` 取大图（数字书号 34 KB，
   cpplatform 书号 197 KB，均实测 200），失败回退原图。
3. `manifest` 必须有一项：`id="cover-image"`、`properties="cover-image"`、`href="images/cover.*"`。
4. `metadata` 必须有 `<meta name="cover" content="cover-image"/>`。
5. `spine` 第一项必须是封面页 `idref="cover-page"`，并且 `guide` 里有
   `<reference type="cover" href="cover.xhtml"/>`。
封面页独立放在 `OEBPS/cover.xhtml`（不是 `text/` 下），`<img src="images/cover.jpg">` 居中满屏。
封面按 magic bytes 判定：JPEG 存成 `cover.jpg` / `image/jpeg`，PNG 存成 `cover.png` / `image/png`。

## 7. 测试策略

没有登录态也要能验证整条链路：

- `test/fixtures/webpage.html`：真实阅读页快照（1.37 MB，含两块 canvas、目录面板 82 条）。
- `test/fixtures/buildDrawLog.js`：从快照的目录面板里取出真实标题与真实正文句子，
  按阅读器同样的 649×863 双栏几何排版，生成与钩子**完全同构**的 `{t,x,y,f,side,seq}` 流。
  快照本身没有 `fillText` 调用（canvas 是像素，DOM 快照存不下），这是唯一诚实的补救方式，
  并且把下游解析器当作纯黑盒来验证。
- `test/parser.test.js`：单元测试（切栏、聚行、标题剥离、折行合并、转义）。
- `test/pipeline.test.js`：绘制日志 → collector → assembler → markdown → EPUB，
  再解包校验 `mimetype` 顺序/压缩方式、`container.xml`、每章一个 xhtml、spine 数量、
  正文总字符、`unzip -l` 交叉验证。
- `test/job.test.js`：用假 reader 跑完整的 `runExportJob`，断言文件落盘、进度阶段、
  中断后仍导出、二次运行按断点续传且不产生重复章节。
- `scripts/fixture-demo.js`：同一条链路的可读版，随便什么时候都能跑出 EPUB（无需登录）。
- `scripts/live-capture-probe.js`：对线上阅读页跑真实注入 + 翻页，打印每页抓到的字形、
  行数、章节切换（只读，不写书）。
- `scripts/turn-probe.js` / `scripts/turn-sequence-probe.js`：验证哪种按键能翻页、
  以及每次按键是否正好前进一屏。

## 8. 安全与边界

- 渲染进程 `contextIsolation: true`、`nodeIntegration: false`，只通过 `preload.js`
  暴露 6 个方法；UI 自带 CSP。
- 阅读器窗口跑在 `persist:weread` 独立分区，与用户日常浏览器 profile 无关。
- 不注入任何上报、不修改页面 DOM 结构、不触发付费接口。
