# 微信读书导出 · WeRead Desktop

把微信读书网页版里**自己有权阅读**的书，导出成本地 EPUB（附带 Markdown 和原始章节文件）的桌面应用。

- Electron 应用，渲染层是原生 HTML/CSS/JS，无框架。
- 登录态保存在独立的 `persist:weread` 分区，**扫码一次长期有效**，不碰你日常浏览器。
- 正文来自阅读器的 Canvas 绘制指令（微信读书网页版正文不是 DOM 文本），通过注入的
  `CanvasRenderingContext2D.fillText` 钩子逐字抓取，再按页面 / 行 / 章节重组。
- 输出：EPUB 3（含目录、封面、插图）+ Markdown。

> **免责声明**：仅供个人学习与离线阅读。请只导出你自己合法购买的书籍，不要传播导出产物。
> 本项目不绕过付费墙、不破解 DRM；无法阅读的书就是导不出来的。

## 来源

抓取与排版逻辑移植自 MIT 协议项目
[WANGXIN-567/weread-book-exporter](https://github.com/WANGXIN-567/weread-book-exporter)
（`crawl_weread.py` / `export_book.py`）。本项目把 Python + Playwright 的实现重写为
Node.js + Electron：

| 上游 Python | 本项目 |
| --- | --- |
| `crawl_weread.py` 的 `HOOK` | `src/core/hook.js`（CDP `addScriptToEvaluateOnNewDocument` 注入） |
| `split_pages` / `page_lines` / `match_catalog_title` | `src/core/parser.js` |
| `crawl_weread.py` 主循环 | `src/core/collector.js` + `src/core/assembler.js` |
| `render_md` / `refine_chapter_text` | `src/core/parser.js` |
| `export_book.py` 的 EPUB 生成（EbookLib） | `src/core/epub.js`（JSZip 手写 OCF/OPF/NAV/NCX） |
| Playwright 翻页 `keyboard.press("ArrowRight")` | `webContents.sendInputEvent`（实测当前构建要 `PageDown`，见下） |
| （无） | `src/core/pipeline.js`：把整条导出流程与 Electron 解耦，便于测试 |

上游用 pyppeteer 的 `Network.setRequestInterception` 的老工具已不可用（该方法在 Chrome 158
被移除），这里改用稳定的 Debugger API，详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 环境

- macOS（本机 macOS 27 / arm64 已验证），也支持 Windows / Linux。
- Node.js 22+。本机没有 Homebrew，用官方独立二进制装到 `~/.local/node`：

```bash
curl -x http://127.0.0.1:7890 -L -o /tmp/node.tar.gz \
  https://npmmirror.com/mirrors/node/v22.11.0/node-v22.11.0-darwin-arm64.tar.gz
mkdir -p ~/.local/node && tar xzf /tmp/node.tar.gz -C /tmp
cp -R /tmp/node-v22.11.0-darwin-arm64/* ~/.local/node/

export PATH="$HOME/.local/node/bin:$PATH"    # 建议写进 ~/.zshrc
node -v    # v22.11.0
```

## 安装与运行

```bash
cd ~/AWS/weread-desktop
export PATH="$HOME/.local/node/bin:$PATH"

npm config set registry https://registry.npmmirror.com
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/   # 首次装 Electron 必须

npm install
npm start
```

`npm start` 打开应用窗口：

1. 粘贴书籍链接（`https://weread.qq.com/web/reader/xxxx`）或直接粘贴书籍 ID；
2. 点「开始导出」，会弹出阅读窗口 —— 首次需要**微信扫码登录**；
3. 登录后自动切双栏模式 → 读目录 → 逐页翻页抓取 → 下载插图/封面 → 生成 EPUB；
4. 完成后点「打开输出文件夹」。

### 登录（扫码一次，长期有效）

- 应用启动就会检测 `persist:weread` 分区里的 `wr_vid` cookie，右上角显示「已登录 · 昵称」或「未登录」。
- 未登录时点「登录」，会打开独立窗口加载 <https://weread.qq.com/>，用手机微信扫码即可；
  检测到 `wr_vid` 出现就自动关闭窗口并把状态写回界面。
- 登录态存在 `app.getPath('userData')/Partitions/weread`（Electron 的 `persist:weread` 分区），
  **重启应用不需要重新扫码**。
- **有效期取决于微信读书服务端**：cookie 过期或服务端要求重新验证时需要重新扫码，应用会回到「未登录」。
- 「退出登录」会清掉该分区的 cookies 与站点存储。
- 「导出登录态 / 导入登录态」把该分区打包成 zip（内含 `cookies.json` 明文凭证），
  换机或重装后可直接导入免扫码。**这个 zip 等于账号访问权限，不要上传网盘、不要分享**；
  应用本身不会把它发送到任何地方。

登录态打包也可以走命令行（和两个按钮同一套代码，便于脚本化备份）：

```bash
npx electron scripts/login-state-cli.js --export=/tmp/weread-login.zip   # 约 755 KB，41 个文件
npx electron scripts/login-state-cli.js --import=/tmp/weread-login.zip
```

如果本机的 Python 版工具已经登录过，还可以直接从它的 Playwright profile 导出、免扫码：

```bash
~/.local/node/bin/node -v >/dev/null
~/weread-book-exporter/venv/bin/python tools/dump_storage_state.py   # -> ~/.weread-assets/storage-state.json
npx electron scripts/import-cookies.js                               # 写进 persist:weread
```

也可以让应用启动时自动导入：`WEREAD_STORAGE_STATE=~/.weread-assets/storage-state.json npm start`。

### 输出位置

```
~/Documents/微信读书导出/<书名>/
├── <书名>.epub          # 成品
├── <书名>.md            # 合并 Markdown
├── chapters/0001.md ... # 每章一个文件
├── raw/chap_0001.json   # 每章图片清单与字数
├── raw/page_0001.json   # 逐页原始块（断点保护）
├── images/*             # 文中插图
├── cover.jpg
└── meta.json            # 书名/作者/简介/目录/统计
```

中途点「停止」或崩溃后，重跑同一本书会**从已完成的章节继续**（沿用上游的断点续传思路）。

## 封面

封面有**两个坑**，都已处理：

1. `bookInfo.cover` 不可信。实测它会给出**另一本书**的封面
   （短视频那本书返回 `.../cover/232/23027232/s_23027232.jpg`，23027232 是别书的书号）。
   所以封面 **只认当前页面 DOM 里真实存在的图片**：优先 `img.wr_bookCover_img` / `og:image`，
   再用两项证据校验——URL 里带本书 bookId，或图片所在面板的文字里出现本书标题；
   `bookInfo.cover` 只有在「和 DOM 中的 URL 完全相同」时才被采用。
   **校验不通过就不写封面，并在日志里告警**，绝不静默塞一张错的书封。
2. 尺寸：`s_`（84×120）、`t6_`（中图）都太小，把文件名前缀换成 `t9_` 得到官方大图
   （数字书号约 34 KB / cpplatform 书号约 197 KB，实测 200）。取不到大图时回退原图。

例如本书真实封面：
`https://cdn.weread.qq.com/weread/cover/20/cpplatform_38d7nffmsbdpxgpsthhaws/t9_cpplatform_38d7nffmsbdpxgpsthhaws1780278113.jpg`

EPUB 里封面必须同时满足四项，否则多数阅读器（含 Calibre）不显示：

```xml
<item href="images/cover.jpg" id="cover-image" media-type="image/jpeg" properties="cover-image"/>
<meta name="cover" content="cover-image"/>
<spine toc="ncx"><itemref idref="cover-page"/>…</spine>
<guide><reference type="cover" href="cover.xhtml"/></guide>
```

封面页独立成 `OEBPS/cover.xhtml`，`<img src="images/cover.jpg"/>` 满屏居中。
`test/epub.test.js` 对这四项逐条断言。

## 测试

```bash
npm test      # 用真实阅读页快照跑通 解析 → 章节 → 段落 → EPUB 全链路
npm run demo  # 同上，但输出一个人能看的 EPUB 到临时目录并打印统计
```

`test/fixtures/webpage.html` 是微信读书阅读页的真实 DOM 快照。正文在 `<canvas>` 里，
快照保留不了 `fillText` 调用，所以测试用快照自带的目录面板（82 条真实标题 + 段落）
按阅读器同样的双栏几何（649×863）重放一份绘制日志，喂给和线上完全相同的解析链路——
不需要登录、不需要联网。详见 `test/fixtures/buildDrawLog.js` 顶部注释。

## 打包（跨平台配置已给出，未签名）

```bash
npx electron-builder --mac      # dmg / zip，arm64 + x64
npx electron-builder --win      # NSIS 安装包
npx electron-builder --linux    # AppImage / deb
```

配置见 `electron-builder.yml`。本仓库不含签名证书与公证流程，分发给他人前请自行处理。

## 已知限制

- 抓到「全书完」页面时停止；若最后一行正好跨页，末尾可能少半句（可在阅读器里翻一页后重跑，断点续传会补齐）。
- 极短的书（<1 万字）一次导出约 1 分钟；长篇建议用「稳妥」节奏避免风控。

- 只能导出**你已经能在网页版阅读**的书；试读/未购买章节抓不到正文。
- 抓取速度受翻页节奏限制（标准档约 1.7–2.6 秒/页），一本 300 页的书大约 10–15 分钟。
  过快可能触发风控，建议「标准」或「稳妥」。
- 版式是「双栏翻页」模式，非滚动模式；切换失败时会沿用当前排版，可能漏字。
- 翻页键：当前阅读器只认 `PageDown`（`ArrowRight` 无效），应用默认发 PageDown，
  连续 4 页无新内容会自动改试 ArrowRight。可用 `scripts/turn-probe.js` 在你自己的
  账号下复核。
- 漫画/图片书只有插图，没有可提取的文字。
- 公众号文章、笔记划线不在导出范围内。

## 目录结构

```
src/main.js            主进程：窗口、登录、注入、翻页、IPC（胶水层）
src/core/pipeline.js   一次完整导出任务（目录/续传/循环/落盘/EPUB），可脱离 Electron 测试
src/preload.js         contextBridge API
src/renderer/          UI（index.html / renderer.js / style.css）
src/core/hook.js       画布钩子 + 图片探测脚本
src/core/parser.js     字形 → 页 → 行 → 章节 → Markdown/HTML
src/core/assembler.js  逐页状态机（章节切分、去重）
src/core/collector.js  翻页循环（可注入 driver，便于测试）
src/core/epub.js       EPUB 3 生成（JSZip）
src/core/images.js     插图/封面下载
src/core/book.js       目录布局、章节落盘、格式导出
src/core/cover.js      封面候选校验（DOM 优先、拒绝别书封面）
src/core/cookies.js    Playwright storageState -> Electron cookie
src/core/login-state.js 登录态 zip 打包/还原（含 cookies.json）
test/                  单元测试 + 快照端到端 + 完整任务测试
scripts/               无需登录即可跑通的 demo 与线上抓取诊断脚本
build/                 应用图标（icon.icns / icon.png）
docs/ARCHITECTURE.md   数据流与设计说明
```

## 许可

MIT（见 `LICENSE`）。上游 `weread-book-exporter` 同为 MIT，版权归其作者。
