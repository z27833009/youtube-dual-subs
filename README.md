# YouTube 双字幕（原语言 + 中文）

在 YouTube 播放器里同时显示两行字幕：**上行中文、下行原语言**。字幕全部来自 YouTube 自己的字幕轨和它自己的「自动翻译」，**不接入任何第三方翻译服务、不需要 API Key、不联网到非 YouTube 域名**。

![效果](screenshot.png)

## 一键安装（从本仓库）

装好 Tampermonkey 后，直接点这个链接就会弹出安装页：

```
https://raw.githubusercontent.com/z27833009/youtube-dual-subs/main/youtube-dual-subs.user.js
```

> 以后仓库里更新了脚本，Tampermonkey 会自动检查到新版本并提示升级。

---

## 一、装哪个？

两个版本功能完全一样（同一份代码），挑一个装着顺手就行：

| 版本 | 适合 | 装法 |
| --- | --- | --- |
| 油猴脚本 | 已经有 Tampermonkey / Violentmonkey | 见下面「方式 A」 |
| Chrome 扩展 | 想当普通插件用、不想装油猴 | 见下面「方式 B」 |

### 方式 A：油猴脚本（最简单）

1. 装 [Tampermonkey](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo)（或 Violentmonkey / 篡改猴）。
2. 打开 Tampermonkey 面板 → 「添加新脚本」，把 `youtube-dual-subs.user.js` 的内容整个粘进去，Ctrl+S 保存；
   或者直接把 `.user.js` 文件拖进浏览器窗口。
3. 打开任意 YouTube 视频，右下角出现「字」小按钮即生效。

### 方式 B：Chrome 扩展（免商店，本地加载）

1. 打开 `chrome://extensions/`，右上角打开「开发者模式」。
2. 点「加载已解压的扩展程序」，选中本目录下的 **`extension`** 文件夹。
3. 刷新已打开的 YouTube 标签页。

> Edge 同理，地址栏输 `edge://extensions/`。

### 装好了但找不到「开启的地方」？

入口**不在浏览器工具栏，也不在 Tampermonkey 的弹窗里**，而是在**播放器内部**：

```
┌──────────────────────────────┐
│                    (字) ← 这里 │  半透明小圆圈，鼠标移上去变亮
│                              │
│         [ 视频画面 ]          │
│                              │
│      中文字幕 / 原语言字幕      │
└──────────────────────────────┘
```

按这个顺序排查：

1. **刷新 YouTube 页面**。脚本是在页面加载时注入的，装之前就开着的标签页不会自动生效。
2. 点一下地址栏右边的 **Tampermonkey 图标**，数字应该是 `1`；点进去「本页面运行的脚本」里应该有本脚本。是 `0` / 没有 → 脚本没启用或没保存成功。
3. 快捷键 **Shift + D** 也能开关双字幕（不需要按钮）。
4. 打开控制台（F12），输入 `document.getElementById('ytds-host')`：
   - 返回一个 `<div>` → 界面已挂载，按钮就在播放器右上角（可能被网页全屏/广告条挡了）；
   - 返回 `null` → 脚本没跑起来，看控制台有没有红色报错。
5. 面板底部那行状态会直接告诉你卡在哪：`未找到播放器` / `加载中…` / `字幕获取失败…`。

> v1.1.0 起，即使字幕取不到，按钮和面板也一定会出现（之前播放器渲染晚于脚本时可能整个界面都不挂载，这是旧版的 bug）。

> **v1.2.0 修复了一个会"卡死中文轨"的 bug**：旧版取不到中文时会调用播放器的字幕 API 切翻译轨道，但少传了 `languageName`，YouTube 自己的字幕菜单就会变成「英语(自动生成) **>> undefined**」并停在坏状态，之后中文怎么都取不到，表现就是你看到的"只有原语言字幕"。现在会带上正确语言名；并且每次加载都会把这种 `>> undefined` 的坏状态自动修回去。
>
> 如果你之前已经被弄坏了，装新版后**刷新一次页面**即可恢复。

> **v1.2.1 修复了"英语视频显示阿拉伯语字幕"**：YouTube 现在会给大量视频生成「自动配音」，一条视频可能带十几条 ASR 字幕轨（排序后第一条常常是阿拉伯语）。旧逻辑「有 ASR 就取第一条」必然选错。现在改为读 `defaultAudioTrackIndex` → `audioTracks[i].audioTrackId`（例如 `en-US.4`），判断你**实际在听哪门语言**，再匹配对应的字幕轨。
>
> **v1.2.2**：同一门语言优先用人工字幕（例如 Fox News 的「英语 - CC1」，有标点、断句更好），没有再退回自动识别；中文轨取不到时会换同语言的其他字幕轨再试一次。

>
> 排错小工具：在视频页控制台执行 `__ytds()`，会打印当前选中的轨道、音轨语言、两条轨的字幕条数和状态：>
> ```js
> __ytds()
> // { audioLang: "en-US", firstTrack: "en-US/manual", secondLang: "zh-Hans", ... }
> ```

---

## 二、怎么用

- 播放器右上角的 **「字」** 小按钮 → 打开设置面板（快捷键 **Shift + D** 开关双字幕）。
- 默认配置：原语言「自动」、第二行「中文（简体）」、隐藏 YouTube 原生字幕、带背景条。
- 面板里可以调：

| 项 | 说明 |
| --- | --- |
| 原语言 | 默认自动识别视频原语言；识别错了可以手动指定 |
| 第二行 | 中文（简/繁）、英/日/韩…或直接关掉，只留原语言 |
| 原声无字幕时 | 视频没有原声语言的字幕轨时怎么办：`显示现有轨（+提示）` 或 `只显示中文` |
| 字号 | 14–44，按播放器高度自动缩放（全屏会同步变大） |
| 高度 | 字幕距播放器底部的百分比，控件出现时自动再上抬 6% |
| 偏移 | ±2 秒微调，字幕整体偏早/偏晚时用 |
| 隐藏原生字幕 | 关掉后 YouTube 自己的字幕会和双字幕重叠，一般保持开启 |
| 背景条 / 交换上下 | 排版微调 |

设置存在 `localStorage`，换视频、重开浏览器都还在。

---

## 三、为什么「只用 YouTube 自己的字幕」

YouTube 的 `playerCaptionsTracklistRenderer.captionTracks` 里，每条语言字幕都有一个 `baseUrl`。这个 URL 的签名（`sparams`）**不包含 `lang` / `tlang`**，所以可以自由改写：

- 原语言：`baseUrl` 原样请求 → 就是 UP 主上传的字幕，或者 YouTube 的自动识别字幕（ASR）。
- 中文：`baseUrl` + `&tlang=zh-Hans` → 就是 **YouTube 官方「自动翻译」** 的那条轨。

两者时间轴天然对齐，所以双语切换不会错位；也没有任何额外网络请求和账号/密钥。

### 取轨优先级（v1.3.0）

**原语言那一行 = 视频的「原声」**，判断顺序：

1. 面板里手动指定的语言
2. `streamingData.adaptiveFormats[].audioTrack` 里 `audioIsDefault: true` 的那条音轨 —— 它的 `displayName` 通常直接写着「英语 (US)原始」。自动配音视频有十几条音轨，只有这条是原声
3. `videoDetails.defaultAudioLanguage`
4. 播放器标记的默认字幕轨
5. 标题的书写系统
6. 盲选（兜底）

同一门语言里优先用**人工字幕**（有标点、断句好），没有再退回自动识别。

**中文那一行**，按质量从高到低：

1. 视频**自带**的中文字幕（人工字幕，`zh-CN`/`zh-Hans`/`zh` 算简体，`zh-TW`/`zh-Hant` 算繁体）
2. YouTube **官方自动翻译**（`tlang=zh-Hans`）
3. 同语言其他字幕轨再试（人工 / 自动识别的翻译可用性不一定一样）
4. 视频自带的中文 ASR 轨（例如中文配音自动生成的字幕）

面板底部会写明用的是哪种：`（内置字幕）`、`（YouTube 自动翻译）`、`（内置·自动）`。

万一视频**根本没有原声语言的字幕轨**（只挂了别的语言的翻译），脚本不会静默乱选，而是在面板和提示条里写明：

> 原声是英语，但没有这条字幕轨，暂用「阿拉伯语 (自动生成)」，可在面板「原语言」里改

这种时候面板里「**原声无字幕时**」可以选：

- `显示现有轨（+提示）`（默认）—— 照常显示那条轨，并一直标明原因
- `只显示中文` —— 原语言那一行留空，画面只留中文

**取字幕的三级兜底**（YouTube 最近对部分 IP / 自动化会话会返回 200 但 0 字节）：

1. 直连 `baseUrl`；
2. 失败时复用页面自己请求过的、带有效签名的 timedtext URL（脚本在 `document-start` 钩住了 `fetch` / `XHR`）；
3. 还失败就让原生 CC 先加载一下，从钩子里捡现成的。

三级都失败时，面板底部会给出提示，并自动恢复显示 YouTube 原生字幕，不会出现「字幕全没了」。

---

## 四、已知限制

- **没有字幕的视频无解**：YouTube 上既没有上传字幕、也没生成自动识别字幕的视频，两条轨都没有，面板会提示「此视频没有可用字幕」。
- **自动翻译的质量就是 YouTube 自己的质量**，不是 GPT 级别；长句、口语、专有名词会有偏差。
- **原语言判断**：优先用 `videoDetails.defaultAudioLanguage`，其次用自动识别字幕的语言，最后用标题的书写系统猜。TED 这类「一个视频挂几十种翻译字幕」的老视频可能判断错，面板里手动选一次即可。
- 直播、首播的滚动字幕没有做特殊处理。
- 需要在 `www.youtube.com` 上；`m.youtube.com`（手机网页版）和嵌入式播放器没适配。

---

## 五、想改默认值

改 `DEFAULTS` 即可（设置面板会覆盖它，除非清掉 `localStorage` 里的 `ytds.settings.v1`）：

```js
const DEFAULTS = {
  enabled: true,
  origLang: 'auto',
  secondLang: 'zh-Hans',  // 想默认繁中改成 'zh-Hant'
  size: 26,
  bottom: 11,
  offset: 0,
  hideNative: true,
  bg: true,
  swap: false,
  showSecond: true
};
```

改完油猴版直接保存；扩展版需要把 `youtube-dual-subs.user.js` 重新拷成 `extension/content.js`，再在 `chrome://extensions/` 点一下刷新。

---

## 六、备选（不想自己维护的话）

- [Language Reactor](https://www.languagereactor.com/) — 功能最全（双语 + 词典 + 悬停查词），部分功能收费。
- GreasyFork 的 [YouTube 双字幕 (Dual Subtitles)](https://greasyfork.org/zh-CN/scripts?q=youtube%E5%8F%8C%E5%AD%97%E5%B9%95) — 逻辑和本脚本接近，作者 lt-hu。
- [HappySubs](https://chromewebstore.google.com/detail/happysubs-%E2%80%94-dual-subtitle/malocefbdblplamcmmmpilepcgllfmnf) / [DuetSub](https://chromewebstore.google.com/detail/duetsub-%E2%80%93-bilingual-subti/gacjhmmjoinbahljhhnbimhdmpafhdkg) — 商店里的双语字幕扩展。

这类工具的共同软肋是「YouTube 改接口就挂」，本脚本的三级兜底就是为了扛这个。

---

MIT License
