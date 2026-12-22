# Music Player for VS Code

在 VS Code 里浏览和播放自己的 Apple Music 资料库。

- **数据层**：扩展宿主直接调用 Apple Music REST API，曲库、艺人、专辑、歌单全部自己管理
- **播放层**：默认由 `beta.music.apple.com` 的 MusicKit 出声；Windows / WSL 上可在设置里选择「Apple Music Windows 客户端」，后台静默驱动已安装客户端（不弹出桌面窗口、无任务栏条目），支持完整的播放 / 暂停、切歌、进度 seek 与音量控制（需客户端已登录，资料库仍走网页登录）。队列完全由扩展控制（顺序 / 随机 / 循环）
- **只支持资料库内的条目**：目录里未加入资料库的曲目受地区授权限制，只能试听，因此不做

**当前状态**：可运行，五种页面与播放控制已实现。开发方案与全部实测记录见仓库中的 `docs/DESIGN.md`（不随扩展发布）。

## 跨 WSL / Windows 使用

Edge 的调试端口只绑 `127.0.0.1`，WSL 内的进程无法直连。扩展因此通过 `bridge/cdp-bridge.ps1`（Windows 侧常驻进程，JSON lines over stdio）驱动浏览器，**无论 VS Code 从 Windows 还是 WSL Remote 打开都能用**，登录态两边共享。

验证方式（两种宿主都可执行）：

```bash
node probe/bridge-e2e.js    # 桥接链路（launch / evaluate / cookie / 错误透传）
node probe/bridge-play.js   # 完整播放链路（真实出声、切歌、seek）
```

## 开发

```bash
npm install
npm run compile
```

按 F5 启动扩展开发宿主，或在命令面板执行 `Music: Open Music Player`。

## 打包安装

改完代码后一条命令即可打包并安装到当前能触达的所有宿主（Windows 与 WSL Remote）：

```bash
npm run deploy              # = ./scripts/install.sh
./scripts/install.sh --package   # 只编译打包，不安装
```

脚本会清空 `out/`、重新编译、生成 `music-player.vsix`，再依次尝试 `code
--install-extension`（WSL）与 Windows 侧 `code.cmd`。任一步装成功与否都会如实打印，
有失败时以退出码 1 结束。装完仍需在 VS Code 里执行 `Developer: Reload Window`，扩展
代码不支持热替换。

## 环境探针

编码前先在 Windows PowerShell 5.1 上确认三个前提（`music://` 协议、SMTC 可读性、本地库文件）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File probe\check-env.ps1
```

## 已知边界

- VS Code webview 未开放 `encrypted-media`，无法在窗口内直接解码受 DRM 保护的音频
- 未使用 Apple Developer Program，Developer Token 通过抓取网页获取，属个人自用路线
- Apple Music API 无歌词端点，歌词来自本地 LRC 或 LRCLIB
- 播放队列由客户端管理，"接下来播放"为只读视图
