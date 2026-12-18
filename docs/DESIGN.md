# Music Player 开发方案

> 状态：协议与可行性已实测完成，正在实现网页播放后端。文中标 **【待实测】** 的结论必须先在目标机器上验证，不得按推测实现。

## 0. 已实测事实（2026-12-14，本机 Windows 11 + Edge）

以下结论均由探针在目标机器上跑出，不是推断。

| 结论 | 证据 |
| --- | --- |
| Edge 支持 Widevine，可播 Apple Music 的 DRM 音频 | `requestMediaKeySystemAccess('com.widevine.alpha', …)` → accepted |
| Edge 不支持 FairPlay | `com.apple.fps` → `NotSupportedError` |
| 网页播放器没有暴露 MusicKit SDK | `typeof window.MusicKit === 'undefined'`，页面是 Svelte SPA，无 shadow DOM |
| 页面控件有稳定的 `data-testid` | 实测存在 `player-bar`、`play-button`、`play-icon`、`song-title`、`main`；svelte 类名带哈希不可依赖 |
| Developer Token 可从网页 bundle 抓取 | `https://music.apple.com/assets/index~*.js`（单文件 3.2MB）内含 3 个 ES256 JWT，`iss=AMPWebPlay` |
| Token 有效期 70 天 | `exp - iat = 6 048 000s` |
| **Token 绑定 Origin** | 带 `Origin: https://music.apple.com` → 200；无 Origin 或 `http://127.0.0.1` → 401 |
| Node 侧可绕开该限制 | Node 不是浏览器，可自行设置 `Origin` 头 → 库/目录数据完全可行 |
| `music://` 不是客户端点歌通道 | 注册表存在 `music` / `itmss` 协议桩，但未声明 Protocol 扩展；实测唤起后播放曲目不变 |
| **无法复用日常 Edge 的登录态** | Edge 159 拒绝在默认 profile 上开调试端口：不带 `--user-data-dir` 或显式指向默认目录，`DevToolsActivePort` 不生成、端口拒连；自定义目录对照组 200 |
| 拷贝 profile 也带不来登录态 | 仅拷 `Local State` + `Cookies` → 端口可开但 `signedIn:false`；整份 604MB 复制 → 同样未登录。cookie 为 app-bound 加密，绑定 profile |
| 日常 Edge 里确实有登录 | 默认 profile 的 Cookies 中存在 `.music.apple.com` 的 `media-user-token`（309B）与 `commerce-authorization-token`，只是密文无法在别处解开 |
| 未登录也可发声（试听） | 点主区 `[data-testid="button-action"] [data-testid="click-action"]`（文字为「试听」）→ `<audio>` 出现，`duration=30`、`mediaKeys=false`、src 指向 `AudioPrevie…` |
| CDP 可读 HttpOnly cookie | `Network.getCookies` 返回完整 cookie（含 HttpOnly），因此登录隔离 profile 后可直接取 `media-user-token` |

### 0.1 阻断性问题：地区限制（2026-12-14 定论）

**网页播放器在本机网络环境下无法获得完整曲目。** 这是 Apple 的授权区域限制，不是代码缺陷。

| 事实 | 证据 |
| --- | --- |
| 账号 storefront 是 `jp`，订阅有效 | `/v1/me/storefront` → `jp`；`/v1/me/library/songs` → 200（有返回数据） |
| 服务端按出口 IP 把 `music.apple.com` 强制 302 到 `/cn` | 尝试 `site=JPN`、`dslang=JP-JA`、`geo=JP`、带全部登录 cookie 等 6 种组合，全部 `302 → https://music.apple.com/cn` |
| `/cn` 商店对 JP 账号只给试听 | 已登录（`signedIn:true`）下点播放 → `duration=30`、`mediaKeys=false`、src 指向 `AudioPrevie…` |
| `beta.music.apple.com` 逃过重定向 | `/jp` → 200，日文 UI，客户端路由正常 |
| beta 上 MusicKit 可用且已授权 | `typeof MusicKit === 'object'`、`mkAuth: true`、`mkStorefront: 'jp'` |
| **但 beta 上仍拿不到完整音频** | `setQueue({song})` 报 `Unable to complete request for https://amp-api.music.apple.com/v1/catalog/jp/songs`；播放产物仍是 30s blob |
| `amp-api` 需要匹配的 Origin | 带 `Origin: https://beta.music.apple.com` + dev token → 200（catalog 数据本身可取） |
| `embed.music.apple.com` 同样只出试听 | 200 可加载，MusicKit 存在但 `isAuthorized:false`（未授权），播放 90s/30s 预览 |

**结论**：曲库、搜索、元数据、歌词的 API 层全部可用（Node 带伪造 Origin）；**音频播放层被地区限制挡住**。要突破只有两条路：让出口 IP 落在日本（代理/VPN），或改用 Apple Music 客户端播放。

**另一条已实测可用的播放路径**：Apple Music Windows 客户端本身能完整播放，且 SMTC 可读状态、可控制（见 §5.3）。深链不能点歌，但客户端播放 + SMTC 遥控是闭环的。

### 0.2 突破口：库内曲目不受地区限制（2026-12-14 实测）

**账号音乐库里的曲目可以完整播放，且带 DRM，就在被强制跳转的 `/cn` 商店上。** 这使「曲库限定播放器」成为可行的完整方案。

| | 目录曲目（不在库内） | 库内曲目 |
| --- | --- | --- |
| `<audio>.duration` | `30` | **`282`（真实时长）** |
| `<audio>.mediaKeys` | `false` | **`true`** |
| 音频源 | `https://audio-ssl.itunes.apple.com/…/AudioPrevie…` | **`blob:` + MSE** |
| 授权 | 无 | **已签发 DRM 内容密钥** |
| 结果 | 30 秒试听 | **完整音质** |

进度实测（`probe/library_play_probe.py`，点击库列表行的播放按钮）：

```
t+ 9.0s: pos 1.0  dur 282  eme True  ready 4
t+10.5s: pos 2.5  dur 282  eme True  ready 4
t+12.0s: pos 4.0  dur 282  eme True  ready 4
t+13.5s: pos 5.5  dur 282  eme True  ready 4
```

`pos` 按真实时间推进，`ready=4`（HAVE_ENOUGH_DATA），条目与 `/v1/me/library/songs` 返回一致。

**机制**：库内条目对账号已授权，播放时走 `/v1/me/library/*`，不经过「目录授权 + 商店地区匹配」这条校验。日志中 `bar` 正确显示 `A Couple Minutes / オリヴィア・ディーン — The Art of Loving`。

**因此产品定位改为：曲库限定播放器（library-only）。**

- 可播放：本账号音乐库中的歌曲、专辑、播放列表全部条目（完整音质）
- 不可播放：目录搜索发现的库外曲目（只能 30s 试听）→ UI 标注「需先加入资料库」
- 这正好是用户要的「我的音乐」体验，且规避了地区限制

### 0.3 最终架构：自有曲库管理 + MusicKit 当音频引擎（2026-12-14 定稿）

**资料库列表自己管理，网页只当播放工具。** 数据走 REST API，音频走 MusicKit，两者都可用。

关键发现：**`beta.music.apple.com` 上的 MusicKit 接受资料库 id 并完整播放**，而且暴露了完整的播放器 API。

| 能力 | 实测结果 |
| --- | --- |
| `setQueue({songs:[libId,…]})` | ✅ 多曲队列，`queue.length = 3` |
| `play()` / `pause()` | ✅ `isPlaying` 正确翻转 |
| `skipToNextItem()` | ✅ `nowPlayingItemIndex` 0→1→2，`duration` 212→189 |
| `skipToPreviousItem()` | ✅ 索引回退到 1 |
| `changeToMediaAtIndex(0)` | ✅ 跳回第 0 首 |
| `seekToTime(90)` | ✅ `currentPlaybackTime` → 91 |
| `shuffleMode` / `repeatMode` | ✅ 0→1 可写；枚举 `off/songs`、`none/one/all` |
| 状态读取 | `nowPlayingItem`、`nowPlayingItemIndex`、`queue`、`currentPlaybackTime`、`currentPlaybackDuration`、`playbackState`、`isPlaying` |

注意：MusicKit 的属性是**非枚举**的，`for…in` 拿不到任何方法；必须按名字直接调用。`currentItem` 不存在，正确的是 `nowPlayingItem`。

**分工**：

```
数据层（扩展宿主，Node）          播放层（隐藏 Edge 窗口）
/v1/me/library/songs|albums|playlists      beta.music.apple.com/{sf}/library/songs
  → 自有曲库、排序、搜索、队列              → MusicKit.setQueue(ids) / play / seek / skip
```

**队列归扩展所有**：`src/core/queue.ts` 维护顺序、随机、循环；每次变更把完整 id 列表交给 `setQueue`，MusicKit 只负责发声与报告位置。不使用 MusicKit 自带的 shuffle，因为它的重排顺序不可观测，会让「接下来播放」列表显示错误。

### 0.4 登录与账号状态（2026-12-14 实测）

| 观察项 | 未登录（全新 profile） | 已登录 |
| --- | --- | --- |
| `mk.isAuthorized` | **`false`** | **`true`** |
| `mk.authorizationStatus` | `0` | `3` |
| `mk.canAuthorize()` | `true` | `false` |
| `mk.canUnauthorize()` | — | `true` |
| `mk.musicUserToken` | 空 | 有值 |
| 页面 DOM `[data-testid="sign-in-button"]` | 可见 | **仍存在**（不可作为判据） |

**判定登录状态只用 `isAuthorized`**，不要用 DOM 按钮是否存在。

**一键登录可行**：`mk.authorize()` 会打开 `https://authorize.music.apple.com/woa?...` 弹窗，但需要给 Edge 加 `--disable-popup-blocking`（CDP 调用没有用户手势，否则被拦）。实测加该参数后弹窗正常打开。

**登出**：`mk.unauthorize()` 存在且 `canUnauthorize: true`，配合 `Network.clearBrowserCookies`（profile 专用于本扩展，清空无副作用）保证状态归零。

### 0.5 WSL 与 Windows 双宿主：PowerShell CDP 桥（2026-12-14 实测）

**需求**：无论 VS Code 从 Windows 侧打开还是 WSL Remote 打开，插件都必须可用。

**障碍**：Edge 的调试端口**只绑 `127.0.0.1`**。实测 `--remote-debugging-address=0.0.0.0` 被忽略，`Get-NetTCPConnection` 只看到 `127.0.0.1:port`。WSL 与 Windows 默认是 NAT 网络，`127.0.0.1` 在 WSL 里指向 WSL 自己，因此 WSL 内的扩展宿主连不上。

**为什么另一个插件没有这个问题**：`copilot-quota-bar` 只做外发 `fetch()` 到远端 HTTPS 服务，从不启动本地进程、不碰本地端口。本插件必须驱动 Windows 上那个持有 DRM 会话的浏览器，这才是受限来源。

**方案**：`bridge/cdp-bridge.ps1` —— 一个 Windows 侧常驻进程，独占 CDP 连接，通过 stdin/stdout 的 JSON lines 与扩展通信。

```
WSL/Windows 的扩展宿主 (Node)
   └─ spawn powershell.exe → bridge/cdp-bridge.ps1   (stdio, JSON lines)
        └─ ClientWebSocket → Edge CDP (127.0.0.1:9223)
             └─ beta.music.apple.com 的 MusicKit → 音频
```

实测结果：

| 项 | 结果 |
| --- | --- |
| PowerShell 5.1 驱动 CDP | ✅ `ClientWebSocket` 可用，**零外部依赖** |
| WSL Node ↔ Windows PowerShell | ✅ 双向 stdio，往返 **2ms**，启动 **1.1s** |
| 桥启动到页面可用 | ⏱ 约 4–7s（含 Edge 启动与 MusicKit 实例化） |
| 中文/引号/换行 JSON 往返 | ✅ 未损坏（`a"b`、`日本語`、`a\b` 均正确） |
| 页面异常透传 | ✅ 以 `page exception: …` 返回 |
| WSL 下完整播放 | ✅ `time 0→6`、`dur=212`、切歌 `idx 0→1`、`seek 60` 全部生效 |

**关键实现细节**：

1. **只附加到 Apple Music 页面**。Edge 启动时会先建一个 `about:blank`，若回退到「任意 page」就会附加到它，导致 `MusicKit === undefined`。
2. **就绪判据是实例而不仅是命名空间**。`window.MusicKit` 先出现，单例后创建；判据用 `getInstance()` 返回且 `isAuthorized` 是布尔。
3. **导航会断开 WebSocket**，桥在轮询失败时自动重新附加。
4. **轮询不得启动浏览器**。桥区分 `-AllowLaunch`：`launch` 才允许启动 Edge，`evaluate`/`send`（状态轮询）遇到未运行直接报 `browser window is not running`，否则关掉窗口会导致每 2 秒重开。
5. **profile 固定在 Windows 侧** `%LOCALAPPDATA%\music-player\browser`，两种宿主共用，一处登录两处可用，且不会把 Edge profile 放到 WSL 的 ext4 上。
6. **WSL 下脚本路径**转为 `\\wsl.localhost\<distro>\…`；Windows 下直接用。
7. 只走桥、不保留直连分支：两条路径意味两套代码，Windows 上多一层 stdio 的代价（亚毫秒级）远小于维护两份连接逻辑。

**依赖变化**：`ws` 与 `@types/ws` 已移除，扩展现在**零运行时依赖**（WebSocket 在 PowerShell 内部）。

### 0.6 播放不弹窗，只在登录时弹窗（2026-12-14 实测）

**需求**：平时放音乐不该冒出一个 Edge 窗口，只在需要人工登录时才显示。

**实测三种隐藏方式**（均用同一已登录 profile 播放真实资料库曲目）：

| 方式 | 播放 | DRM | 可见窗口 |
| --- | --- | --- | --- |
| `--headless=new` | ✅ `time 0→6`，`dur=212` | ✅ `mediaKeys=true` | **0** |
| `--window-position=-32000,-32000` | ✅ 同上 | ✅ | 0 |
| `--app=<url>` + 移出屏幕 | ❌ CDP 接收超时 | — | — |

**采用 `--headless=new`**：完全不创建窗口，比“移到屏幕外”更干净，也不会被窗口切换/多显示器影响。

**登录必须可见**：Apple 的登录页要人工交互，所以 `signIn()` 用 `visible` 模式。

**关键实现细节**：

1. **模式必须持久化**。最初模式只存在 PowerShell 进程内，桥一重启就丢了，导致「切到 visible」时复用了无头实例，登录弹窗永远看不见（实测 `visible windows: 0`）。现在写到 `<profile>/.bridge-mode`，重启后仍能判断当前实例类型。
2. **切换模式要重启 Edge**：`headless` 与窗口模式无法热切换，必须结束进程再拉起。
3. **只结束使用我们 profile 的进程**。用 `Get-CimInstance Win32_Process` 按 `CommandLine -like '*<profileDir>*'` 精确匹配，避免误杀用户自己的 Edge。
4. **无头下补充三个参数**，防止窗口不可见时被判定为后台从而节流音频：`--disable-background-timer-throttling`、`--disable-renderer-backgrounding`、`--disable-backgrounding-occluded-windows`。

**实测结论**：

```
headless plays library tracks : YES   (dur=212s, mediaKeys=true)
windows hidden while playing  : YES   (可见窗口 0)
sign-in opens a window        : YES   (可见窗口 1)
```

> 关于可闻性：`mediaKeys=true` 且 `currentPlaybackTime` 真实推进，证明解码与 DRM 授权链完整；但**声音是否真的从扬声器出来无法用脚本验证**，需人工听觉确认一次。

### 0.7 实机试用暴露的四个坑（2026-12-14 修复）

真机跑起来后发现的，全部是脚本、探针、类型检查都测不到的：

| 现象 | 根因 | 修复 |
| --- | --- | --- |
| 整个界面四周有 20px 留白，不到面板边缘 | VS Code 给每个 webview 注入 `body { padding: 0 20px }`（`index.html` 的 defaultStyles，位于 `@layer vscode-default`）。我只覆盖了 `margin`，没写 `padding` | `body { padding: 0; overflow: hidden }` |
| 播放条横跨整个窗口，盖住侧边栏下方 | 网格 `grid-template-areas: "nav main" / "bar bar"`，`bar` 占满两列 | 改为 `"nav main" / "nav bar"`，侧边栏贯通到底，播放条只在内容列 |
| 刷新资料库报 `Cannot read properties of undefined (reading 'localeCompare')` | 资料库里有条目的 `artistName` 缺失，`deriveArtists` 把 `undefined` 当成 key 放进 Map，排序时崩溃 | 归一化为 `trim()` 后的非空字符串，空名直接跳过；`probe/library-derive-test.js` 覆盖该场景 |
| 登录后窗口不消失；切回无头时桥进程直接退出（exit 21） | 见下方三点 | 见下方三点 |

**模式切换的三处顺序问题**（都只有真机连跑才会暴露）：

1. **模式检查必须在「已连接」短路之前**。原来 `Ensure-Connection` 先 `if (ws open) return`，长驻桥永远忽略模式变更，登录窗口关不掉。
2. **不能从桥内部强杀自己的子进程 Edge**。实测 `Stop-Process` 掉 msedge 后，桥以 exit 21 退出（`trap` 也捕获不到，说明不是 PowerShell 异常）；而从**另一个** PowerShell 杀 Edge 则无事。改用 CDP `Browser.close` 让 Edge 自行退出，桥稳定。
3. **`ClientWebSocket.Dispose()` 在已关闭的套接字上会从后台回调抛异常**并终止进程。统一收口到 `Close-Socket`：先 `Abort()` 再 `Dispose()`，两处都 try/catch。

### 0.8 浏览器进程归属：残留实例为什么总能坑到人（2026-12-14 修复）

**现象**：反复出现「`the player page did not load`」，查下去总有一个旧 Edge 占着
`%LOCALAPPDATA%\music-player\browser`（实测残留 10 个 msedge 进程），端口却是上一次
的（9265/9266），扩展要的 9223 永远没人监听。

**两个根因**：

1. **桥从不关闭浏览器**。`quit` 只 `Close-Socket` 就退出，Edge 留了下来。VS Code 重载
   → 扩展宿主重启 → `dispose()` 写 `quit` 后**立刻** `child.kill()`，PowerShell 来不及
   处理请求，浏览器同样留下。
2. **强杀也杀不干净**。`Start-Process` 返回的 PID 不是 Edge 真正的浏览器进程，杀父进程
   后渲染进程继续活着并保持 profile 占用（实测 `Stop-Process` 后仍有 10 个 msedge）。
   同一 profile 的新进程只会向旧实例「交接」，因此**新端口不会出现监听**。

**修复**（`bridge/cdp-bridge.ps1` + `src/play/bridge.ts`）：

| 位置 | 行为 |
| --- | --- |
| `Stop-ProfileEdge` | WMI 枚举 `msedge.exe`，按 `CommandLine` 含本扩展 profile 目录筛选；从命令行正则取出 `--remote-debugging-port`，用 CDP `Browser.close` 让浏览器自杀，最后对漏网的进程 `Stop-Process` |
| `quit` | 关套接字后调用 `Stop-ProfileEdge`，桥退出即浏览器退出 |
| 启动前 | `Ensure-Connection` 在端口未监听时先 `Stop-ProfileEdge` 再 `Start-Edge`，残留状态自愈 |
| `CdpBridge.dispose()` | 写完 `quit` 等待子进程自行退出（3s 兜底才 kill），不再抢先杀掉请求 |

**代价**：WMI 枚举约 170–310ms，只在「端口未监听」的启动路径上付，冷启动实测仍是
3.8s（`probe/signin-cold.js`）。回收后 `probe/leftover-recovery.js` 实测：残留 10 → 0，
同一 profile 上重新 attach 成功且可播放。

**语义变化**：关闭 VS Code 会连带关闭浏览器（音乐停止）。这是刻意的——浏览器是扩展的
子资源，不是常驻服务；换来的是任何一次会话都不会给下一次留坑。

### 0.9 设置页的值列为什么对不齐（2026-12-14 修复）

**现象**：设置页六个行的值（`已登录`、更新时间、引擎 URL、`JP`、`显示`、`9223`）
落在六个不同的横向位置，和歌曲页的表格也不是一个宽度，右侧空出一大块。

**两个根因**：

1. **值是 flex 里被推着走的**。`.setting-row` 是 `display: flex`，标签 `flex: 1`
   吃掉剩余空间，值紧跟在标签后面 —— 所以值的起点由「该行按钮有多宽」决定。
   实测值列左边缘为 `[682, 742, 653, 796, 718, 692]`，六个位置全不同；按钮右边缘
   反而是统一的 806，说明只有值列是坏的。
2. **宽度是随手定的**。`.settings` 写死 `max-width: 720px`，而歌曲表格是
   `width: 100%; max-width: 1180px`，切页时内容块右边缘会跳。

**修复**（`media/view/style.css`）：

| 属性 | 改为 | 理由 |
| --- | --- | --- |
| `.setting-row` | `display: grid`，`minmax(0,1fr) 240px 128px` | 值列和按钮列定宽，不再随按钮宽度浮动 |
| `.setting-value` | `justify-self: end; text-align: right` | 右对齐后六行共用一条右边缘 |
| `.settings` | `width: 100%; max-width: 1180px` | 与 `.table` 同宽，切页不跳 |
| `.setting-label .hint` | `white-space: pre-line` | 资料库行传的是 `\n` 分隔的两行，之前被折成一个长串 |

**验证**（`probe/ui_probe.py` 新增断言）：值列右边缘 `[1085]×6` 全等；按钮列全等；
`.setting-row` 与 `.table` 的右边缘同为 1231；`Emulation.setDeviceMetricsOverride`
把视口压到 700px 时 `scrollWidth <= innerWidth`（无横向滚动），行宽 409。

**顺带修掉一个探针自身的假阳性**：`ui_probe.py` 原来固定用 8971 端口起
`http.server`，而 WSL2 会把 Windows 的 `127.0.0.1:8971` 转发进 WSL。WSL 里残留的旧
服务（19:51 起的那次）于是继续供着 `/tmp/mp-ui` 里的**旧 main.js**，页面执行的是已经
被删掉的代码，断言全部通过但结论是假的（表现为「加了音量同步，实测仍是 100」）。
现在改为取空闲端口，并在断言前先 `urlopen` 校验返回的 HTML 里带有本次构建的
`?v=<stamp>`，不匹配直接退出。

### 0.10 缓存、诊断与歌词（2026-12-14）

**缓存现状**：资料库快照存在 `globalState['library']`，`activate` 时读回，启动**不**
重取；`devToken` 同样持久化并提前 24h 刷新。真正缺的是两块：

| 数据 | 之前 | 现在 |
| --- | --- | --- |
| 专辑/歌单曲目 | 每次播放都分页重取 | `LibrarySource.trackCache`，键 `kind:id`，`load()` 时清空 |
| 艺人封面 | 空块（库 API 无 artist 图片） | 取其第一张专辑的封面，零额外请求 |
| 刷新时效 | 只显示绝对时间 | 显示「N 分钟前」+ 超过 24h 提示刷新 |

**诊断**（`src/diagnostics.ts`）：一个 `音乐播放器` 输出通道 + 200 条环形缓冲。
`report()`、`apiGet` 非 2xx、歌词每个 provider 的成败都写入。命令
`music.showDiagnostics`，设置页也有一行「诊断」显示最近一次失败并可打开日志。

`vscode` 用**惰性 require**：顶层 `import` 会让 `out/api/library.js` 在纯 Node 探针里
直接 `Cannot find module 'vscode'`。

**歌词**（`src/lyrics/`）：实测决定源，不是照抄方案。

| 源 | 实测 | 结论 |
| --- | --- | --- |
| `lrclib.net/api/get` | 200，~1.6s | 主源，`syncedLyrics`/`plainLyrics` |
| `api.lrc.cx/lyrics` | 200，~0.9s | 备源，直接返回 `.lrc` |
| `lyrics-api.cc.cd` | DNS 不存在 | 不实现 |
| 网易 `/api/search/get/web` | 超时 24s | 不实现（公开接口需加密签名，另一个量级） |

`/api/get` 是精确匹配且可能只返回纯文本，所以它和 `/api/search` 的结果**一起排序**：
先按曲长接近程度，再优先 `syncedLyrics`。修正前 `夜に駆ける` 拿到的是纯文本，修正后
是 61 行同步歌词。

歌词缓存按 `trackId`，命中与未命中都缓存（重复查询只会增加两个免费公益服务的负载）。
UI 是覆盖在 `.main` 上的面板，不切换页面，所以资料库滚动位置和侧栏都保留；高亮取
「最后一个时间戳 ≤ 当前进度」的行，空时间行显示 `·` 以免看起来卡住。

**探针修正**：`ui_probe.py` 的 `smoke` 桩补上 `createOutputChannel` 与
`context.extension.packageJSON`，否则新增的诊断初始化会让冒烟测试假失败。

### 0.11 状态栏浮窗为什么一悬停就消失（2026-12-14 修复）

**现象**：鼠标停在状态栏 `Music` 上，浮窗刚出现就消失；按住 Alt/Shift 时更明显。

**根因**：`refreshState()` 每 2s 轮询一次，`setStatusText()` 每次轮询**无条件**重写
`status.text` 和 `status.tooltip`。VS Code 在 tooltip 被重新赋值时会销毁当前 hover，
所以浮窗最多存活 2 秒。修之前是纯文本 `${title}\n${artist} — ${album}`。

**修复**（`src/extension.ts` + `src/ui/tooltip.ts`）：

| 位置 | 行为 |
| --- | --- |
| `setStatusText` | 以 `trackId\|paused` 为键，键不变直接 return；切歌/暂停才写 |
| 浮窗内容 | `MarkdownString`：`supportHtml` 内嵌封面 data URI、`$(watch)` 时长、三个 `command:` 链接按钮、末行「打开播放器」 |
| 封面 | 按 `trackId` 缓存 data URI（上限 80），每次切歌只下载一次 |

**为什么不用远程 URL**：hover 里的远程图片不可靠；参考同一 workspace 的
`copilot-quota-bar`，它把 SVG 图表以 `data:image/svg+xml;base64` 内嵌，这是已验证可用
的做法。

**为什么不显示实时进度**：进度每 2s 变化，把它放进 tooltip 就等于每 2s 重写一次，正好
回到本 bug。浮窗只显示总时长。

**验证**（`probe/status-tooltip.js`）：连续 5 次相同状态 → `text` 写 1 次、`tooltip`
写 1 次、封面请求 1 次；暂停切换仍会重写；已缓存曲目切回不再请求；tooltip 含
`<img width="120"`、`command:music.previous|playPause|next`、`3:09`、转义后的标题。

### 0.12 打包安装脚本（2026-12-14）

之前每次改动都要手敲三条命令（compile / vsce package / 两次 install），容易漏掉某一
个宿主。现在收口为 `scripts/install.sh`，`npm run deploy` 是别名。

**踩到的两个坑**（都是"脚本看起来成功但其实没装"）：

1. **Path 形态**：给 `powershell.exe` 传 `/mnt/c/...` 会得到 `CommandNotFoundException`，
   而脚本仍在 `installed` 计数里 +1，谎报成功。必须用 `wslpath -w` 转成 `C:\...`。
2. **退出码来源**：`powershell ... | grep -v warning` 的退出码是 `grep` 的，不是
   PowerShell 的；`grep` 在没有匹配行时返回 1。改成输出重定向到临时文件、由 PowerShell
   本身决定成败，`grep` 仅用于过滤显示。

另外 `cmd.exe` 在 UNC 工作目录下会打印警告，用 `Set-Location $env:USERPROFILE` 消除。

**验证**：正常路径 exit 0 且两台宿主都打印 installed；把 vsix 路径改成不存在后
`1 failure(s)` 且 exit 1（用 `bash script >log 2>&1; echo $?` 读，不能读管道尾部的
`$?`）。

### 0.13 表格滚动区的三个 UI bug（2026-12-14 修复）

**现象**：歌曲列表滚动后，粘滞表头**上方**还能看到滚过去的行；三位数行号被截成
`1...`；切页时内容区右边缘横向跳动约 15px。

**根因（全部实测）**：

| bug | 实测 | 原因 |
| --- | --- | --- |
| 行出现在表头上方 | 表头 `top=24`，`.main` 顶部为 0 | `.main` 的 `padding-top: 24px` 让粘滞表头钉在 padding 内侧，那 24px 成了行可以透出的缝 |
| 行号被截断 | `.col-index` 宽 40px | 单元格左右内边距共 20px，只剩 20px 装不下三位数 |
| 右边缘跳动 | 设置页 1231 / 表格页 1216 | 表格页可滚动出现滚动条，内容宽度少 15px |

**修复**（`media/view/style.css`）：

- `.main` 改为 `padding: 0 28px 32px`，`padding-top` 移到 `.head`（视觉不变，滚动口顶边
  与表头静止位置重合）
- `.col-index` 40px → 56px
- `.main` 加 `scrollbar-gutter: stable`，可滚动与否内容宽度一致

**顺带修掉一个从来没生效的功能**：`appendSongRows` 的分批渲染挂在
`content.onscroll`，但 `.content` 没有任何 CSS 规则、根本不可滚动，真实的滚动容器是
`.main`。实测 500 首时永远只渲染 200 行。现在钩子挂在 `.main`（`scroller()`）。

**验证**（`probe/ui_probe.py` 新增「songs scrolling」段）：

- 表头 `offsetInsideMain: 0`
- 表头带宽内 `elementFromPoint` 命中全是 `TH`（背景不透）
- 滚到底并派发 scroll 后行数 `200 -> 400`
- 末 5 个行号 `clipped: false`
- 设置页与表格页右边缘同为 `1216`

**探针上的两个坑**：程序化 `scrollTop` 不派发 scroll 事件，`Input.synthesizeScrollGesture`
在该页是空操作 —— 两者都让修复看起来没生效。最终用「滚到底 + 显式派发 scroll」验证钩子
本身，并在注释里写明这一点。

### 0.14 艺人封面缺失 + 子页面（2026-12-14）

**艺人封面为什么没有图**：代码里早就有「取该艺人第一张专辑封面」的逻辑，但**已落地的
快照是旧版生成的**。实测 `globalState['library']`：

```
album  with artworkUrl: 528/533   ← 有
artist with artworkUrl:   0/328   ← 没有，连字段都不存在
fetchedAt: 20:23:49   vs  该字段的代码写入时间 20:24:33
```

缓存**没有 TTL、也没有结构版本**，所以 reload 多少次都不会更新。这正面印证了 §0.10 里
留的隐患。

**修复**：`Library` 增加 `schema` 字段，常量 `LIBRARY_SCHEMA = 2`。`activate` 读到不
匹配的快照就丢弃并写 `undefined`，同时记一条诊断。丢弃后没有数据，所以 `openPanel` 在
「已登录且无缓存」时自动拉一次，不再让界面停在「正在读取资料库…」。

顺带确认了 API 事实：`/v1/me/library/artists` **存在**，返回真实 id（`r.T0jMryj`），
但 `attributes` **只有 name，没有 artwork**；`/v1/me/library/artists/{id}/albums` 返回
404。所以从专辑封面派生是唯一可行且零额外请求的做法。

**子页面**（对齐 Apple Music 的信息架构，实测 `/jp/library/artists/r.T0jMryj` 的头部
是「艺人 + 名称」加专辑区）：

| 位置 | 之前 | 现在 |
| --- | --- | --- |
| 艺人列表 | 点击无反应 | 进入艺人页 |
| 专辑网格 | 点击立即播放 | 进入专辑页 |
| 子页头部 | — | 封面 152px + 标题 + 副标题 + 统计 + 播放/随机播放 |
| 返回 | — | 标题左侧 `‹`，回到来源列表并恢复导航高亮 |

艺人页的专辑与歌曲**全部来自本地快照过滤**，不发请求：`albums.filter(artist===name)`、
`songs.filter(artist===name)`。专辑页的曲目也先按 `album + artist` 从快照挑，挑不到就
提示「点击播放从这张专辑开始」，播放时仍走 `playAlbum` → `tracksOf` 拿准确列表。

新增宿主消息 `playArtist` 与 `playTrack`（后者带完整曲目数组，用于子页表格点行从中间
开始播）。

**验证**：`probe/ui_probe.py` 新增「detail pages」段 —— 艺人列表 `withImg: 1`、艺人页
`hero/heroArt/sections` 齐备、返回后导航高亮恢复；专辑页有播放按钮且发出
`playAlbum`；`probe/cache-schema.js` 断言旧快照被丢弃（`stale snapshot wipe: true`）
而当前版本的快照保留。

### 0.15 播放页（正在播放全屏）（2026-12-14）

点击迷你播放条左侧的封面/标题进入全屏播放页，对齐 Apple Music 的布局：左列大封面 +
标题 + 进度 + 传输控制 + 音量，右列同步歌词。原来的歌词浮层并入本页，`词` 按钮与封面
是两个入口。

**实现要点**：

| 位置 | 说明 |
| --- | --- |
| `#now` | 双列 `grid`：`minmax(320px,0.85fr) / minmax(0,1.15fr)` |
| 封面 | 迷你条给的是 `96x96`，页面把 `96x96` 换成 `600x600` 取大图 |
| 控制 | 上一首/播放暂停/下一首/随机/循环/进度/音量，全部走与迷你条相同的消息 |
| 歌词 | 复用 `parseLrc` 与高亮逻辑，`updateLyricsPosition` 只在页面打开时跑 |

**一个必须记住的坑**：浮层最初写成 `position: absolute; inset: 0`，挂在 `.main`（滚动
容器）里。**只要资料库滚动过，绝对定位的参照就是滚动内容的盒子，浮层跑到视口外**，截图
里完全看不到。改为 `position: fixed` 后与滚动位置无关。这类 bug 只有截图或 hit-test 能
发现，DOM 断言（`hidden === false`）会全部通过。

**验证**（`probe/ui_probe.py` 的 now playing 段）：封面点击打开、大图 URL 含
`600x600`、标题/副标题、进度与剩余时间、五个传输按钮、歌词请求与高亮、`toggle`/`next`
/`seek` 消息发出、`✕` 与 `词` 都能关闭、页面零错误。

### 0.16 卡片悬浮、专辑/歌单/艺人页、去掉「词」按钮（2026-12-14）

四项 UI 对齐 Apple Music：

| 位置 | 改动 |
| --- | --- |
| 专辑卡片 | 悬浮时露出播放按钮与「…」；播放按钮直接播，卡片本体进详情页 |
| 专辑页 | 220px 封面 + 标题 + 艺人 + 年份，动作行（圆形随机 + 胶囊播放），曲目列表 |
| 歌单页 | 同上，曲目由宿主 `tracksOf('playlist', id)` 取（不在快照里） |
| 艺人页 | 同结构 + 专辑网格 + 该艺人歌曲 |
| 迷你条 | 移除「词」按钮，进入播放页只保留点封面这一个入口 |

**新增消息 `tracks`**：`{kind:'album'|'playlist', id}` → 宿主回
`{type:'tracks', kind, id, tracks}`。webview 只接受与当前 `detail` 匹配的回应，避免用户
已经返回后旧响应把页面盖掉。宿主侧复用 `LibrarySource.trackCache`，同一张专辑反复进入
不重复分页。

**曲目行改为 Apple Music 的三列**（序号 / 标题 / 时长），不再复用五列表格：专辑页里
「艺人」「专辑」列对每一行都相同，是纯噪音。

**布局修正**：

- 详情页隐藏页面级 `#title`。之前 h1 和 hero 的 h2 都显示专辑名，重复了一次
- `.grid` 由 `minmax(150px, 1fr)` 改为 `repeat(auto-fill, 176px)`：`1fr` 会把单张专辑
  拉满整行，与 Apple Music 的固定卡片尺寸不符
- 合并了重复的 `.card` 规则

**一个自己踩的坑**：整体替换子页面代码时漏掉 `sectionTitle` 的定义，艺人页在
`content.replaceChildren` 之前抛 `ReferenceError`，表现为「标题变了但内容还是上一页」。
`window.__errors` 没有记录到，只能靠打印 `content.innerHTML` 才看出来。教训：删改代码
块后要确认被引用的辅助函数仍在。

**验证**（`probe/ui_probe.py`）：卡片 `play/more` 按钮各 1 个、点播放发出 `playAlbum`、
专辑页 hero/播放/随机齐备且首次进入显示「正在读取曲目…」、收到 `tracks` 后渲染 3 行并可
点行播放、歌单页发出 `kind:'playlist'` 请求且同样 3 行、艺人页有 hero + 1 张专辑卡、返回
后导航高亮恢复、`lyrics-toggle` 已不存在、页面零错误。

### 0.17 右侧栏（队列 / 歌词）与音量浮层（2026-12-14）

三张参考图其实是一件事：Apple Music 的**右栏**可以在「次はこちら（Up Next）」和「歌词」
之间切换，外加一个独立展开的音量浮层。

| 位置 | 实现 |
| --- | --- |
| 右栏 | `.app.has-side` 时才多出 300px 列，关闭时资料库保持原宽度 |
| 队列 | `☰` 打开，每行 缩略图 / 标题+艺人 / 时长，当前曲目高亮，点行 `jump` |
| 歌词 | `词` 打开，复用同一份歌词数据，字体比全屏页小一档 |
| 音量 | 点喇叭展开胶囊浮层（slider + 喇叭图标），点外部关闭 |

**两个必须记住的坑**：

1. **`.bar` 有 `overflow: hidden`**，所以放在它内部的 `position: absolute` 浮层会被在
   条的上边缘直接切掉一半。改为 `position: fixed`（`bottom: 96px`）后正常。
2. **侧栏打开会压窄播放条**，`.quality`（"Apple Music"）被挤成两行。加
   `white-space: nowrap`。

**歌词渲染器合并**：全屏页和侧栏以前会各写一份。现在 `fillLyrics(body, sourceEl,
fixedSource)` 一份代码服务两处，`updateLyricsPosition` 同时遍历两个容器但只在可见的那
个上做 `scrollIntoView`，避免把隐藏容器滚到某个位置。打开侧栏时补一次 `requestLyrics()`
—— 否则歌词从未请求过的曲目会一直停在「正在获取歌词…」。

`词` 按钮回到播放条右侧（上一轮按参考图移除，现在侧栏需要它的入口）；进入全屏播放页仍
然可以点封面。

**验证**（`probe/ui_probe.py`）：侧栏默认隐藏、`☰` 打开后 3 行且当前曲高亮、宽 300、
点行发出 `jump`、同一按钮再点即关；`词` 打开后 `#side-body` 渲染 4 行歌词且高亮跟随
95s、全屏页歌词仍是 4 行不受影响、`✕` 关闭；音量浮层默认隐藏、点击展开、拖动发出
`volume:0.7`、全屏页滑块同步到 70、点外部关闭；页面零错误。

### 0.18 Cover Flow 专辑视图（2026-12-14）

复刻经典 iTunes/iPad Cover Flow：封面沿一条浅弧排布，中心正对，两侧绕 Y 轴旋转并后退
到 Z。设置页可切换「网格 / Cover Flow」，保存在 `music.albumView`。

**几何**（`CF_SHAPE`，偏移 0–5 的 x/z/rotateY/scale/变暗）：

| \|k\| | x | z | rotateY | scale | dim |
| --- | --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0° | 1.00 | 0 |
| 1 | 216 | -108 | 62° | 0.95 | 0.10 |
| 2 | 362 | -186 | 68° | 0.89 | 0.26 |
| 3 | 468 | -242 | 72° | 0.84 | 0.42 |
| 4 | 545 | -282 | 74° | 0.80 | 0.56 |
| 5 | 604 | -312 | 75° | 0.77 | 0.66 |

`k` 是**小数**（`albumIndex - pos`），所以相邻档位之间线性插值；用 `Math.round` 取整会
让每张封面在档位之间跳变，这是第一版的实际错误。超过 5 档沿同一直线外推，直到移出画面。

**性能设计**（实测 avg 16.7ms / p95 16.8ms / max 16.8ms，连续 85 帧零掉帧）：

| 手段 | 效果 |
| --- | --- |
| 固定 17 个节点，按 `albumIndex % 17` 复用 | 滚动一格只改写 **1** 个节点的内容；实测 5 格 → `srcWrites: 5` |
| 只改变 `transform` / `opacity`，且用 `dataset.shape` 去重 | 不触发重排；空闲时连样式写入都没有 |
| 输入累加 + `requestAnimationFrame` 合帧 | 一次指针/滚轮事件不产生一次绘制 |
| 容器 `perspective` 而非 `preserve-3d` | 子元素被拍平，`z-index` 可预测地决定叠放，且 `-webkit-box-reflect` 仍能工作 |

**两个视觉坑**：

1. **反射方向**。`-webkit-box-reflect` 的 mask 是从反射框顶部往下的，
   `linear-gradient(transparent 62%, rgba(255,255,255,.25))` 等于「紧贴封面的部分透明、
   越往下越亮」，看起来像一块地板。正确写法是
   `linear-gradient(rgba(255,255,255,.32), transparent 52%)`。
2. **标签不能放在被反射的元素里**。每张封面下方的标题会被镜像复制一份并压在反射上。
   改为舞台里单独一个 `.cf-caption`，只显示居中那张。

**交互**：滚轮（横/竖都会用）、拖拽（每 130px 一张）、`←`/`→`、点击侧边封面把它转到中
间、点击居中封面进入专辑页、`Enter` 打开居中专辑。停手 150ms 后吸附到最近一张，用
`is-settling` 类临时加 260ms 过渡（拖拽期间不能有过渡，否则跟手会延迟）。

**生命周期**：离开专辑页时 `destroyCoverFlow()` 取消 rAF 与定时器，避免后台空转。

**顺带修的**：`settings` 变化时只有设置在设置页才重绘，所以在专辑页切换视图不生效。现在
`auth` 消息会比较前后 `albumView`，变化且在专辑页时重绘一次。

### 0.19 专辑为什么会重复（2026-12-14 修复）

**现象**：专辑网格/Cover Flow 里同一张封面出现两次。

**先排除自己的 bug**（实测，不是猜测）：

```
缓存快照   : albums 533, duplicate ids 0, duplicate name+artist 15
API 直连   : 逐页走完 533 行, unique ids 533, duplicate ids 0, same name+artist 15
```

分页没有重复取，ID 也没重复。所以重复来自**数据本身**：Apple 的音乐库对同一张专辑会
存在两条记录。

**为什么会有两条**：把专辑加入资料库、之后又把其中的曲目单独加入，Apple 会留下一条
"空壳"专辑记录。两条记录 `trackCount` 不同：

```
l.zy8BEq1 -> MAYHEM | レディー・ガガ | tracks=2
l.8GM47bg -> MAYHEM | レディー・ガガ | tracks=0
```

除 ID 与 `trackCount` 外，标题/艺人/年份/封面 URL 完全一致，所以 UI 上就是同一张图的
两份。

**修复**（`src/api/library.ts`）：`Album` 增加 `trackCount`，加载时按
`artist + title` 归并，**保留 tracks 多的那条**（这样点进去仍能列出曲目）。

- 不能只按 ID 去重：两条 ID 不同，是真实存在的两个资源
- 不能保留第一条：顺序不定，可能留下 `trackCount: 0` 的空壳

**验证**：

- `probe/album-dedupe-test.js`：正序/逆序输入结果一致、保留有曲目的那条、同名不同艺人
  不合并、无重复输入时长度不变
- 真实账号：`raw albums 533 → after dedupe 518`，`dupes remaining 0`

**一个如实说明**：归并后仍有 **4 张** `trackCount: 0` 的专辑，它们是**没有对应记录的
独立空壳**（不是重复项），点进去曲目列表为空。这是账号数据本身的残留，清理需要在
Apple Music 应用里操作，扩展不做删除。

**顺带**：`LIBRARY_SCHEMA` 2 → 3，旧快照自动失效并重拉一次，否则缓存里的重复项会
继续显示（这正是 §0.14 加 schema 字段的意义）。

### 0.20 所有可取回的数据都落盘缓存（2026-12-14）

**盘点**（改动前）：资料库快照和 devToken 已持久化，但另外三样只在内存里 ——
**每次 reload 全部重新下载**。

| 数据 | 之前 | 现在 |
| --- | --- | --- |
| 资料库快照 | `globalState`，schema 校验 | 不变 |
| Developer Token | `globalState`，提前 24h 刷新 | 不变 |
| 歌词 | 内存 `Map`，重启即失 | `lyrics.json`，400 条 |
| 专辑/歌单曲目 | 内存 `Map`，重启即失 | `tracks.json`，300 条 |
| 状态栏封面 | 内存 `Map`，重启即失 | `covers.json`，60 条 |

**实现**（`src/cache.ts`）：一个 `JsonCache<T>`，一个键值文件，落在
`context.globalStorageUri` 下。刻意不 import `vscode` —— 调用方传目录进来，这样纯 Node
探针也能直接测。

四个必须做对的地方：

1. **写入合并**：`set()` 只排一个 400ms 的定时器，页面里一次解析几十条歌词不会重写几十
   次文件；`deactivate()` 兜底 `flush()`。
2. **原子写**：先写 `.tmp` 再 `rename`，进程被杀不会留下半截 JSON。
3. **损坏不致命**：`JSON.parse` 失败当作空缓存继续跑，不让一个坏文件拖垮扩展。
4. **LRU 上限**：重新 `set` 会刷新位置，所以淘汰的总是最久未用的一条。

**测量**（`probe/cache-e2e.js`，真实数据 + 真实 provider）：

```
session 1 lyrics  : 32 lines (2591ms)      ← 真的走了 lrclib
session 1 tracks  : 2 (886ms)
session 2 lyrics  : 32 lines (0ms)         ← 关掉 fetch，只读磁盘
session 2 tracks  : 2 (0ms)
identical         : true true
```

session 2 里 `global.fetch` 被替换成抛异常，token/cookie 取值也换成抛异常，结果依然完全
一致 —— 证明它是**纯磁盘**取到的，没有偷偷发请求。

**验证**：`probe/cache-persist-test.js` 覆盖八项 —— 跨实例读回、未命中也缓存、防抖真的
落盘、上限淘汰最旧、重新 set 保命、坏文件恢复、`clear()` 持久化。设置页新增「本地缓存」
一行显示条数与占用字节，并可一键清空。

**`LIBRARY_SCHEMA` 没变**：歌词/曲目/封面的键都是 id，与结构无关，不需要跟着失效。

### 0.21 歌曲列表的封面与悬浮播放（2026-12-14）

歌曲表格左侧加封面：默认显示行号，鼠标悬浮时封面盖住编号并显示播放图标，与 Apple
Music 一致。

**为什么合并在同一个单元格里**：Apple Music 的做法是编号和封面共用第一列，而不是并排
两列。并排会让表格左侧多出 32px 的固定宽度，而一列刚好够用。

**实现**：

| 部分 | 做法 |
| --- | --- |
| 结构 | `.col-index` 里同时放 `.row-number` 与 `.row-art`（含 `<img>` + `.row-play`） |
| 默认态 | `.row-art { display: none }`，编号可见 |
| 悬浮态 | `tr:hover .col-index:has(.row-art img) .row-art { display: flex }`，编号 `opacity: 0` |
| 无封面 | 没有 `artworkUrl` 的行不渲染 `<img>`，`:has()` 不匹配，编号保持可见 |

用 `:has(.row-art img)` 而不是给每行加类，是为了让「有没有封面」成为 CSS 唯一的判断
来源 —— 数据缺失的行自然退化为纯编号，不需要 JS 分支。

**性能**：`<img loading="lazy">`，843 首歌不会在首屏同时发起 843 个请求，只有滚入视口的
封面才下载。行本身仍由 `appendSongRows` 分批追加（每次 200 行）。

**验证**（`probe/ui_probe.py`）：120 行的合成库 `withImg: 120`（全部带图）、
`loading: "lazy"`；闲置时 `.row-art` 的 `display` 为 `none`；用 CDP
`CSS.forcePseudoState` 强制 `:hover` 后变为 `flex` 且编号 `opacity: 0`；行号仍然不被
省略（`clipped: false`）；页面零错误。

### 0.22 艺人头像是圆形（2026-12-14）

艺人列表的缩略图改为圆形，歌单保持方形 —— 形状本身就是两种列表的区分。

实现上给艺人缩略图多加一个 `thumb-round` 类（`border-radius: 50%`），而不是把
`.list-item .thumb` 的 `4px` 直接改掉：那个类同时被歌单列表使用，一起改会把歌单也变成
圆形。

**验证**（`probe/ui_probe.py`）：艺人页 `border-radius` 计算值为 `50%`；歌单页仍为
`4px` 且不含 `thumb-round` 类 —— 确认改动没有溢出到另一处。

### 0.23 播放条改成毛玻璃浮层（2026-12-14）

播放条从「占满内容列底部的实心条」改成浮在内容之上的圆角胶囊：
`backdrop-filter: blur(26px) saturate(170%)` + 55% 背景色 + 发丝边框 + 投影。

**为什么必须改成浮动**：`backdrop-filter` 只能采样**绘制在它背后**的内容。原来播放条占据
网格的独立一行（`grid-template-rows: 1fr 84px`），它背后是空的 —— 加模糊不会有任何视觉
变化。改成 `position: absolute` 压在内容之上、网格对应行收成 0 之后，滚动中的封面和行才
真正被模糊。

**四个配套改动**：

| 改动 | 原因 |
| --- | --- |
| `grid-template-rows: 1fr 0` | 播放条不再占行，内容区可以使用到窗口底部 |
| `.app:not(.is-gated) .main { padding-bottom: 116px }` | 否则最后一行永远被浮条盖住 |
| `.app.has-side .bar { right: 312px }` | 右栏打开时浮条不能压到侧栏上 |
| `z-index: 10`，全屏播放页为 20 | 全屏页要盖住浮条，浮条要盖住内容 |

**相对定位改为绝对定位后必须复核的旧断言**：`bar clear of nav`（浮条左边界 ≥ 侧边栏右
边界）与 `nav full height`（侧边栏仍然贯通到底）实测都保持为真。

**验证**（`probe/ui_probe.py`）：`backdrop: blur(26px) saturate(1.7)`、
`tint: rgba(..., 0.55)`、`position: absolute`、`left: 232`、`content clearance: 116px`、
「bar clear of nav」仍然为真、页面零错误；全屏播放页仍能盖住浮条并正常打开关闭。

### 0.24 每次打开都重新拉资料库（2026-12-14 修复）

**现象**：每次打开播放器都显示「正在读取资料库…」，等好几秒。

**根因是我上一轮引入的**：为专辑去重把 `LIBRARY_SCHEMA` 从 2 升到 3，而 `activate` 的
逻辑是「版本不匹配就整份丢弃」：

```ts
if (cached && cached.schema === LIBRARY_SCHEMA) { library = cached; }
else { void context.globalState.update('library', undefined); }
```

实测证据：

```
磁盘快照 : schema 2, albums 533, songs 843, has trackCount: false
代码常量 : LIBRARY_SCHEMA = 3
扩展日志 : WARN [cache] discarding library snapshot (schema none != 2)
```

即「结构变了就丢弃」这个策略本身错了：它的代价是让 479 KB、843 首的快照全部失效，而
实际变化只是**新增了一个字段**。

**修复**（`src/extension.ts`）：不再丢弃，改为**迁移 + 后台校正**。

| 情况 | 处理 |
| --- | --- |
| `songs` / `albums` 不是数组 | 仍然丢弃（数据真的坏了） |
| 缺 `trackCount` | 补 0（只会失去同名专辑的取舍依据，不影响渲染） |
| 缺 `playlists` / `artists` | 补空数组 |
| schema 不同 | 立刻渲染这份快照，并置 `needsRefreshOnOpen` |

`openPanel` 看到 `needsRefreshOnOpen` 时先 `postMessage` 再 `void refreshLibrary()` ——
用户瞬间看到内容，几秒后数据自动变新，不会再有一次阻塞式全量拉取。

**顺带修掉的静默失败**：写快照原本是 `void storage?.update(...)`，失败（拒绝、超大值）完
全无感知，磁盘会一直停在旧快照。现在 `.then(undefined, error => diagnostics.error(...))`，
失败会进诊断日志。

**验证**（`probe/cache-migrate-test.js`，9 项）：

```
older snapshot kept  : true      ← 旧快照不再被丢
not wiped            : true
trackCount defaulted : true      ← 缺失字段被补齐
songs preserved      : true
schema upgraded      : true
current kept as-is   : true      ← 当前版本快照原样保留（trackCount=3 未被覆盖）
garbage discarded    : true      ← 真正损坏的数据仍会丢弃
empty start          : true      ← 无缓存时不写任何东西
```

原来的 `probe/cache-schema.js` 断言的是「旧快照必须被丢弃」——那正是这次被推翻的行为，
已删除，避免留下一个断言错误设计的测试。

**探针上的坑**：`library` 是模块级变量，同一个进程里连续 `activate` 会残留上一次的结果，
导致后两个断言假失败。改为每次 `delete require.cache` 后重新 `require`。

### 0.25 点击播放后 1–3 秒才出声（2026-12-14 实测定位）

**先把延迟量化，再决定改什么**（`probe/play-latency.js`、`play-split.js`、
`play-when-audio.js`、`ready-cost.js`，各三次采样）：

| 阶段 | 实测 |
| --- | --- |
| `probe()` + `isAuthorized`（我们的代码） | **3–8ms** |
| `ensureReady()` 整体 | 3–8ms |
| `mk.setQueue()` | 382–1298ms |
| `mk.play()` | 1400–2487ms |
| `play()` resolve → 音频真实出声 | **~20ms** |

结论：**延迟 100% 在 MusicKit 内部**（解析队列元数据 + DRM 授权 + 建立音频流），我们的
封装只占千分之几。所谓「点了之后没反应」其实是**界面没反应**，不是音频慢。

**试过并否决的两条优化**：

1. **不 await setQueue，直接 play**（race）。看起来 4–11ms 就出声，但验证发现
   `mk.play()` 自己会等队列就绪 —— 整条 race 仍要 1803ms，且拿不到错误、`nowPlayingItemIndex`
   在拿到队列前是 -1。**否决**。
2. **跳过 setQueue 只 play**。948–1249ms 确实更快，但那是续播当前队列，不是切到点击的
   那首。语义不对，**否决**。

**实际改动：让界面在点击瞬间给出反馈**。宿主在队列已知、音频未起时先发一条
`{type:'playing', phase:'loading'}`，webview 立刻把播放条切到「曲名 + 正在加载…」、
播放键变成 `…`；真实 `state` 到达后覆盖它；失败则发 `phase:'failed'` 把界面还原，不会
卡在加载态。

**验证**（`probe/ui_probe.py` 的 playback feedback 段）：

```
idle bar        : {"title":"未在播放","toggle":"▶"}
loading shown   : {"title":"A PERFECT WORLD","sub":"The Kid LAROI · 正在加载…","toggle":"…"}
real state wins : {"sub":"The Kid LAROI — BEFORE I FORGET","toggle":"⏸"}
failure clears  : 未在播放
```

### 0.26 页面宽度不随窗口变化（2026-12-14 修复）

**实测**（视口 1600px，可用内容宽 1324px）：

| 页面 | 改前实际用 | 结论 |
| --- | --- | --- |
| 歌曲 | **1180** | 右侧留 144px 死区 |
| 设置 | **1180** | 同上 |
| 专辑 / 艺人 / 歌单 / 队列 | 1309 | 本来就是流式，填满 |

所以不是「所有页面都这样」—— 只有歌曲和设置被 `max-width: 1180px` 卡住，而列表/网格页
一直是流式的。两页上限不一致会让切页时右边缘跳动，这个约束本来就是多余的。

**修复**（`media/view/style.css`）：删掉 `.table` 与 `.settings` 的 `max-width: 1180px`，
两者都改成 `width: 100%`。

**改后实测**：六个页面在 1324px 可用宽度下全部用到 1309px（差额是 `scrollbar-gutter`
预留的 15px）。

**仍然刻意保留的宽度限制**：

- `.lyric-lines` 560px（全屏页）/ 720px（侧栏之外的部分）—— 歌词是长文本，行宽过大会
  显著降低可读性，这属于正常的排版约束，不是布局 bug。
- `#gate` 460px —— 登录卡片居中，刻意不铺满。

**回归**：窄窗口（700px）仍无横向溢出；设置页的值列与按钮列仍然对齐；设置页与歌曲表格
的右边缘仍然相同（1216）；页面零错误。

### 0.27 缓存 TTL、进度插值、封面采样、Esc（2026-12-14）

四件事一起做，都是上面几轮遗留的问题。

**1. reload 就全量拉（TTL 缺失）**

上一轮把「schema 不匹配就丢弃」改成「迁移后立即展示」，但没有时间维度：只要 schema 变了
就每次打开都后台刷新一次。现在加了明确规则：

| 条件 | 行为 |
| --- | --- |
| 快照 schema 不同，或 `fetchedAt` 超过 **1 天** | 立即展示，后台刷新 |
| 其余情况 | **只展示，不请求** |

`probe/cache-migrate-test.js` 断言了边界：

```
1 min old : refresh false
23h old   : refresh false
25h old   : refresh true   (still shown)
no timestamp: refresh true
```

**2. 进度 2 秒一跳**

宿主的轮询本来就是 2s，所以 `positionMs` 每 2 秒才更新一次，秒数自然跳 2。加了一个
`requestAnimationFrame` 插值器 `tickProgress()`：以「最后一次状态 + 收到后经过的时间」算
当前位置，只改时间文本和两个滑块的 `value`，值没变就不写 DOM。

实测：`rAF in 600ms: 37`（约 60fps，未被节流），`label advances 0:09 -> 0:10 -> 0:11`。

顺带修掉一个真实缺陷：`seeking` 原来被两个滑块**共用**，拖动其中一个会把另一个和时钟一起
冻住。改成 `seekDragging.bar` / `seekDragging.page` 两个独立标志。

**3. 封面糊**

根因是 `state()` 里把 `{w}`/`{h}` 硬替换成 96，所有显示位置都在放大同一张小图。现在保留
模板交给 UI，各显示点按实际渲染尺寸取图：

| 位置 | 取图 | 理由 |
| --- | --- | --- |
| 迷你条 | 96 | 显示 40 CSS px，覆盖 2x |
| 状态栏 tooltip | 240 | 显示 120 CSS px，覆盖 2x |
| 全屏播放页 | 600 | 显示至 380 CSS px，覆盖 2x |

**4. Esc 关闭**

按层级从内到外：全屏播放页 → 音量浮层 → 右侧栏。实测逐层生效。

**登录后自动收起窗口**：`watchAuth` 在检测到 `isAuthorized` 后调用 `hideWindow()`（即 `attach('hidden')`），用户不需要手动关闭登录窗口。

**Node 侧超时**：`launch` 单独给 150s（桥内部可能先等旧 Edge 退出，再等 MusicKit 实例化），其余请求 45s。原统一的 45s 在冷启动时会误报「请求超时」。




**未登录时的页面行为**：访问 `/{sf}/library/songs` 会被重定向到 `/{sf}/home`，因此登录窗口落地页是首页，用户能看到原生「サインイン」按钮作为兜底。



**方向调整**：产品定位为「曲库限定播放器」——只播放账号音乐库内条目，完整音质由受控 Edge 窗口播放 `music.apple.com/{sf}/library/...`（见 §0.2）。库外目录曲目标注为「需先加入资料库」，不做试听。


**由此确定的方向**：曲库数据由扩展宿主（Node）带伪造 Origin 调用 REST API。**音频播放改用客户端 + SMTC**（网页播放受地区限制，见 §0.1）。

**登录策略**：隔离 profile **必须登录一次**，这是唯一可行路径（默认 profile 被浏览器封死，cookie 无法搬运）。这一次登录同时产出 `media-user-token`，供曲库 API 使用。

## 1. 目标

一个可安装到 VS Code 的扩展：

- 右下角状态栏图标，悬停浮窗显示封面 / 曲名 / 艺人，以及播放、上一曲、下一曲按钮
- 点击图标在 editor 区打开完整播放器面板
- 面板包含五个页面：正在播放、歌曲、艺人、专辑、歌单，另有设置页
- 布局参考 Spotify 桌面端 / Apple Music iPad 端
- **音频默认由受控 Edge 窗口播放 `music.apple.com`**（AAC 256k，已接受音质劣化）
- 客户端后端只保留接口，暂不实现
- 曲库数据来自用户自己的 Apple Music 账号

## 2. 硬约束（决定了技术选型，不可绕过）

### 2.1 VS Code 内无法解码 Apple Music 音频

三个独立原因，任一条都足以否决：

1. **webview 权限策略未开放 EME。** 已核对 VS Code 源码 `src/vs/workbench/contrib/webview/browser/pre/index.html`，内层 iframe 的 `allow` 属性被硬编码为：

   ```js
   const allowRules = ['cross-origin-isolated;', 'autoplay;'];
   ```

   只在额外条件下追加 `local-network-access`、`clipboard-read`、`clipboard-write`。**其中没有 `encrypted-media`**，因此 `navigator.requestMediaKeySystemAccess()` 会被策略层直接拒绝。
2. Electron 桌面版不附带商业 Widevine CDM。
3. FairPlay 只存在于 Apple WebKit 内核。

**结论**：音频只能由 (a) Apple Music 客户端或 (b) 带 CDM 的外部浏览器产生。范围限定为这两种。

### 2.2 不开 Apple Developer Program（$99/年）的后果

| 能力 | 需要的凭证 | 结论 |
| --- | --- | --- |
| 目录搜索、歌曲 / 专辑 / 艺人详情、封面 | 免费 `itunes.apple.com/search`、`/lookup` | 可用 |
| **用户自己的曲库**（`/v1/me/library/*`） | Developer Token + Music User Token | 官方途径为 0，只能网页抓取 |

**因此 Developer Token 通过抓取 `music.apple.com` 网页 bundle 获得。** 这条路线属于"个人自用工具"，不满足上架条件（违反 Apple Music API 条款），分发范围需自行把握。功能上不受影响。

### 2.3 歌词没有官方 API

已核对 Apple Music API 完整端点清单（Songs / Albums / Artists / Playlists / Search / Ratings / Charts / Recommendations / History），**不存在 lyrics 资源**，MusicKit JS 也没有歌词接口。客户端内那套逐字滚动歌词是私有能力。

歌词三级回退：

1. 本地文件同目录 `.lrc` 或内嵌标签
2. LRCLIB 按 artist / title / album / duration 精确查询
3. LRCLIB 模糊搜索取首条

Apple 曲库歌曲基本只能走 LRCLIB，**覆盖率与精度会明显低于客户端内置歌词**，属固有上限，非实现问题。

## 3. 总体架构

两个正交接口。UI 层只认识这两个接口，不知道后端是谁。

```mermaid
graph TD
    UI[webview 面板<br/>五页 + 设置] --> Q[QueryService<br/>排序/筛选/分组]
    Q --> L[LibrarySource]
    Q --> P[PlaybackBackend]
    L --> T[TokenManager]
    T --> W[music.apple.com<br/>网页抓取]
    L --> A[Apple Music API]
    P --> SM[SMTC 桥<br/>PowerShell 子进程]
    P --> C[Apple Music 客户端]
    P --> E[受控 Edge 窗口<br/>CDP]
    SM --> C
    SM --> E
```

关键点：**两个后端共用同一套 SMTC 桥**。客户端和 Edge 都会把媒体会话说上报给 Windows，所以播放/暂停/上一曲/下一曲/seek/进度 只需要写一遍。

```ts
// 数据：歌从哪来
export interface LibrarySource {
	readonly id: 'apple-web';
	isReady(): boolean;
	songs(): Promise<Track[]>;
	albums(): Promise<Album[]>;
	artists(): Promise<Artist[]>;
	playlists(): Promise<Playlist[]>;
	playlistTracks(id: string): Promise<Track[]>;
	searchLibrary(q: string): Promise<SearchResult[]>;
	searchCatalog(q: string): Promise<SearchResult[]>;
	lyricsOf(track: Track): Promise<Lyrics | undefined>;
}

// 播放：声音从哪来、怎么控
export interface PlaybackBackend {
	readonly id: 'client' | 'browser';
	readonly quality: 'client-max' | 'aac256';
	readonly queueControl: 'external';

	start(track: Track): Promise<void>;
	pause(): Promise<void>;
	resume(): Promise<void>;
	next(): Promise<void>;
	previous(): Promise<void>;
	seek(positionMs: number): Promise<void>;

	readonly nowPlaying: NowPlaying | null;
	onDidChangeState: vscode.Event<NowPlaying | null>;
}
```

`queueControl: 'external'` 是必须接受的降级：队列由客户端（或网页）管理，"接下来播放"只能是只读视图，不能任意重排。

## 4. 数据层

### 4.1 TokenManager

|  | Developer Token | Music User Token |
| --- | --- | --- |
| 形态 | ES256 JWT，载荷含 `iss`、`iat`、`exp` | 不透明字符串 |
| 来源 | `music.apple.com` 网页 JS bundle | 登录后的 Cookie |
| 有效期 | 约数个月，**可本地解析 `exp`** | 未知，由服务端决定 |
| 刷新策略 | 到期前 24 小时主动刷新；401 兜底 | 仅 401/403 触发重新登录 |
| 存储 | `globalState`（明文可，无敏感度） | `context.secrets`（加密） |

#### 抓取流程（作为产品功能内建，不是一次性手工操作）

**Developer Token**

1. `GET https://music.apple.com/{storefront}` 取 HTML
2. 从 HTML 提取 `<script src>` 指向的 JS bundle URL
3. 逐个 `GET`，正则匹配 JWT：`eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`
4. base64url 解码载荷，校验 `alg === 'ES256'`、存在 `iss` 与 `exp`
5. 保存 `exp`，到点自动重取

> **【待实测】** bundle 数量与路径、token 是否被拆成多段字符串拼接。若被拆分，需要改为在 JS 文本里做反向拼接后再匹配。这一步必须实际跑一次并记录真实正则。

**Music User Token**

推荐做法：**受控 Edge 配置目录 + CDP**，而不是解密浏览器 cookie 数据库。

1. 以 `--user-data-dir=<globalStorage>/browser-profile` 启动 Edge，附带 `--remote-debugging-port=<配置>`
2. 打开 `music.apple.com`，用户完成登录（含 2FA）
3. 通过 CDP `Network.getCookies` 读取 `media-user-token` **【待实测确认 cookie 名】**
4. 写入 `context.secrets`

不做默认浏览器 cookie 库解密的原因：Windows 上 Chromium 的 `Cookies` SQLite 由 DPAPI 加密，需要原生模块，且随浏览器升级易碎。

**这个 Edge profile 同时就是浏览器播放后端使用的 profile** —— 一次登录，两用。即使用客户端后端，Edge 也只在登录/刷新时启动。

兜底路径：提供"从开发者工具复制粘贴"的手工入口。

#### 失效与刷新

- 启动时用 `GET /v1/me/storefront` 探活，失败才提示登录
- 刷新单飞（single-flight），并发请求共享同一次刷新
- 401/403 → 进入 `reauthRequired` 状态：UI 顶部横幅 + "重新登录"按钮，**不做自动重试循环**
- 设置页显示 token 状态：有效 / 剩余天数 / 已失效

### 4.2 API 端点

请求头：`Authorization: Bearer <devToken>` + `Music-User-Token: <userToken>`

| 用途 | 端点 |
| --- | --- |
| 全库歌曲 | `GET /v1/me/library/songs?limit=100&offset=n&include=catalog` |
| 全库专辑 | `GET /v1/me/library/albums?limit=100&offset=n` |
| 全库歌单 | `GET /v1/me/library/playlists?limit=100&offset=n` |
| 歌单曲目 | `GET /v1/me/library/playlists/{id}/tracks?limit=100&offset=n` |
| 库内搜索 | `GET /v1/me/library/search?term=&types=library-songs,library-albums,library-playlists` |
| 目录搜索 | `GET /v1/catalog/{sf}/search?term=&types=songs,albums,artists,playlists` |
| 歌曲详情 | `GET /v1/catalog/{sf}/songs/{id}` |

要点：

- 分页上限 `limit=100`，`offset` 递增，直到返回数量小于 limit
- 库歌曲的 `playParams.id` 是 **catalog id**，`music://` 深链必须用它，不能用 library id
- **艺人页从 songs 聚合**（按 `artistName` 分组），不依赖 artist 端点，避免额外授权问题
- 专辑页同理可从 songs 聚合；若 `/v1/me/library/albums` 可用则优先用，**【待实测】**

### 4.3 缓存

- 库快照落盘 `globalStorage/library.json`，含 `fetchedAt`
- 启动先读缓存秒开，后台静默增量刷新
- 提供手动刷新命令

### 4.4 歌词

- LRCLIB：`GET https://lrclib.net/api/get?artist_name=&track_name=&album_name=&duration=`，免鉴权
- 命中解析 LRC 行级时间戳；未命中走 `/api/search` 取首条
- 解析结果按 track id 缓存在内存

## 5. 播放后端

### 5.1 browser 后端（当前实现）

- 用独立 profile 启动 Edge：`--remote-debugging-port=<port> --user-data-dir=<globalStorage>/browser`
  - 独立 profile 让登录态持久化，且不污染用户日常浏览
  - **不能改用默认 profile**：Edge 159 禁止在默认数据目录上开调试端口（见 §0）
  - **不能搬运 cookie**：app-bound 加密绑定 profile，复制目录无效（见 §0）
  - 加 `--autoplay-policy=no-user-gesture-required`，程序化触发播放不被策略拦截
- `start(track)`：CDP `Runtime.evaluate` 设 `location.href` 到曲目页，等页面出现主区播放控件后点击
  - 选择器：`[data-testid="button-action"] [data-testid="click-action"]`
  - 该按钮未登录时文字为「试听」、登录后为「播放」；**不要**用货架上的 `button.play-button`，那是推荐专辑
- 状态：直接读页面自身的 `<audio>`（EME 要求 HTMLMediaElement，播放时必然存在）
  - `currentTime` / `duration` / `paused`，无需外推
  - `mediaKeys` 非空 = 完整曲目；`duration ≈ 30` 且无 `mediaKeys` = 未登录试听
- 控制：播放暂停、seek 直接操作 `<audio>`；上一首/下一首点击 `player-bar` 内带 aria-label 的按钮
- 登录检测：`[data-testid="sign-in-button"]` 是否存在
- 音质上限 **AAC 256k**，不支持无损与 Atmos
- 风险：依赖 `data-testid` 与 URL 规则，Apple 改版会断。这是本方案唯一的脆弱点，集中在 `src/play/web-backend.ts`

### 5.2 client 后端（暂缓）

实测 `music://` 不能用于点歌（见 §0），因此该后端在找到可靠的点歌方式前不实现。一旦实现，接口与 5.1 相同，UI 无需改动。

### 5.3 SMTC 桥（当前不使用）

常驻 PowerShell 子进程（必须 `powershell.exe` 5.1，pwsh 7 无 WinRT 投影），JSON Lines 协议：

- 输入：`playpause` / `next` / `previous` / `seek <ms>` / `quit`
- 输出：`{"type":"state","sessionId":..,"title":..,"artist":..,"album":..,"artworkB64":..,"positionMs":..,"durationMs":..,"state":"playing"}`

实现要点：

- **只在启动时 spawn 一次**，不要每次轮询都起进程（冷启动 + WinRT 类型加载约 0.5–1 秒）
- 缓存 manager 与 session，仅在会话变更时重建
- 轮询间隔 1–2 秒，相同快照去抖，避免状态栏闪烁
- 按 AUMID 区分后端：客户端 vs `msedge`
- 进度用 `position + (now - lastUpdatedTime)` 外推，`lastUpdatedTime` 是 UTC

## 6. UI

### 6.1 状态栏

- `createStatusBarItem(StatusBarAlignment.Right, 100)`
- 文本：播放中 `$(play) 曲名 — 艺人`，暂停 `$(debug-pause) 曲名`，空闲 `$(music) Music`
- 点击 → 打开主面板

### 6.2 悬停浮窗

能力边界（VS Code 无自定义浮窗 API）：

- `MarkdownString`，`isTrusted = true`
- 按钮用命令链接：`[$(play)](command:music.playPause)`
- 封面：`![](data:image/png;base64,...)` **【待实测是否能渲染及尺寸限制】**
- 若图片不渲染，降级为纯文字 + 命令链接，封面只保留在主面板

### 6.3 主面板布局

```
┌────────────┬────────────────────────────────────┬──────────────┐
│ 搜索框      │ 页面标题 + 副标题 + 操作按钮        │  [封面]      │
│            │                                    │  曲名 / 艺人  │
│ ● 正在播放  │                                    │              │
│ ○ 歌曲      │      内容区（虚拟滚动）             │  歌词滚动区   │
│ ○ 艺人      │                                    │              │
│ ○ 专辑      │                                    │              │
│ ○ 歌单      │                                    │              │
│            │                                    │              │
│ ──────     │                                    │              │
│ 歌单列表    │                                    │              │
│            │                                    │              │
│ ⚙ 设置     │                                    │              │
├────────────┴────────────────────────────────────┴──────────────┤
│ [封面] 曲名 / 艺人   ◀◀  ▶  ▶▶   ─────●─────  3:21/4:05  🔊    │
└────────────────────────────────────────────────────────────────┘
```

- `grid-template-columns: 240px 1fr 300px`，底部固定 72px
- 右栏可折叠 → 变成 Apple Music iPad 式两栏
- 全部颜色使用 `--vscode-*` 变量，跟随主题

### 6.4 各页面

| 页面 | 内容 |
| --- | --- |
| 正在播放 | 大封面（取主色做背景模糊）、曲名/艺人/专辑、歌词同步滚动、可折叠 |
| 歌曲 | 虚拟滚动表格：`# / 标题 / 艺人 / 专辑 / 时长`，列排序，双击播放，当前曲高亮 |
| 艺人 | 封面网格（取 songs 聚合），点击进详情：该艺人全部歌曲 + 专辑 |
| 专辑 | 封面网格，点击进详情：曲目列表 + "播放整张" |
| 歌单 | 左栏列表 + 内容区详情，支持新建 / 改名 / 删除本地歌单 |
| 设置 | 后端选择、storefront、Edge 路径与端口、歌词源、token 状态与重新登录、状态栏开关 |

封面 URL 处理：`artwork.url` 中的 `{w}x{h}` 替换为实际尺寸，列表 64x64，网格 300x300。

### 6.5 交互约定

- 单曲双击播放，右键菜单：播放 / 下一首播放 / 加入歌单 / 复制链接
- 面板聚焦时空格切换播放/暂停
- 库数据加载中显示骨架屏，不阻塞导航

## 7. 目录结构

```
music-player/
├─ package.json
├─ tsconfig.json
├─ docs/DESIGN.md
├─ probe/check-env.ps1          # 环境探针，先跑这个
├─ media/
│  ├─ icon.svg
│  └─ view/                     # webview 前端
│     ├─ index.html
│     ├─ style.css
│     └─ main.js                # 待实现
└─ src/
   ├─ extension.ts              # 组合根，唯一做后端选择的地方
   ├─ core/                     # 纯 TS，无 vscode 依赖，可单测
   │  ├─ model.ts               # Track / Album / Artist / Playlist / Lyrics
   │  ├─ query.ts               # 排序、筛选、分组
   │  └─ lrc.ts                 # LRC 解析
   ├─ api/
   │  ├─ tokens.ts              # TokenManager
   │  ├─ apple.ts               # Apple Music API 客户端
   │  └─ lyrics.ts              # LRCLIB
   ├─ play/
   │  ├─ backend.ts             # PlaybackBackend 接口 + 类型
   │  ├─ client-backend.ts      # music:// 深链
   │  ├─ browser-backend.ts     # Edge CDP
   │  └─ smtc.ts                # 子进程管理与 JSON 行解析
   └─ ui/
      ├─ panel.ts               # webview 宿主、消息路由
      └─ statusbar.ts
```

前端不引入构建工具链，直接手写 ES module + CSS，通过 `asWebviewUri` 加载。理由：规模不大，无需打包，减少一层构建复杂度。

## 8. 分期计划

| 期 | 内容 | 验收标准 |
| --- | --- | --- |
| **P0** | `probe/check-env.ps1`、`probe/token_probe.py`、`probe/web_player_check.py` | 已完成，结论见 §0 |
| **P1** | 骨架：状态栏、面板、三栏布局、webview 与宿主消息通道 | 面板能开，按钮能触发宿主命令 |
| **P2** | browser 后端：Edge 启动、CDP 连接、点歌、播放暂停、seek、上下曲、状态读取 | 点歌能播，状态栏与面板 2s 内同步 |
| **P3** | TokenManager（含 70 天有效期自动刷新）+ 库拉取 + 歌曲/艺人/专辑/歌单四页 | 真实账号数据正确渲染，分页完整 |
| **P4** | 歌词：LRCLIB + 行级同步滚动 | 与音频偏差 < 200ms |
| **P5** | 设置页 + 状态栏悬停浮窗（含封面实测） | 设置即时生效；悬停退化路径正确 |

## 9. 仍未验证项

1. 登录状态下点击 `[data-testid="play-button"]` 是否真的开始播放（未登录探针无法证明）
2. 播放时 `<audio>` 是否出现在主文档（EME 要求它存在，但需实测确认可见性）
3. `player-bar` 内上一首/下一首按钮的 aria-label 文案（队列为空时按钮不渲染）
4. 用户登录后 `media-user-token` 的 cookie 名与取值方式
5. `/v1/me/library/*` 在伪造 Origin 下是否同样放行
6. 状态栏 tooltip 能否渲染 `data:` 图片

`probe/web_player_check.py` 覆盖 1、2、3（需先 `--login` 登录一次）。

### 开发环境注意

CDP 走 TCP `127.0.0.1:<port>`。若 VS Code 以 WSL Remote 打开本目录，扩展宿主运行在 Linux，**无法访问 Windows 的该端口**，浏览器后端会连接失败。调试本扩展请从 Windows 侧打开项目目录。

## 10. 配置项

| 键 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `music.playbackBackend` | `client` \| `browser` | `client` | 音频后端 |
| `music.storefront` | string | `cn` | 目录请求与深链使用的地区 |
| `music.browserPath` | string | `""` | 浏览器路径，空为自动探测 |
| `music.debugPort` | number | `9223` | 受控浏览器调试端口 |
| `music.showStatusBar` | boolean | `true` | 状态栏开关 |
