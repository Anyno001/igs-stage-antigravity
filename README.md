# IGS 演出舞台 · Antigravity 插件

将 **Immersive Galgame System (IGS)** 完整舞台接入 Google Antigravity（反重力），支持自动读取反重力未归档对话与历史楼层、电脑内置/外部浏览器大屏演出、以及手机同局域网实时同步与双向回复。

## 功能特性

- **开箱即用**：内置 13 MB 精简 IGS 核心，大体积默认背景/字体/BGM/贴纸自动按需回退 CDN，零硬编码路径。
- **自动读取已有对话**：直接读取反重力本地未归档对话列表与历史楼层（自动过滤已归档会话、子代理会话及撤回分支）。
- **纯净正文提取**：支持 `<content>...</content>` 包裹规范，自动剥离系统进度汇报与过渡提示。
- **独立 API 与生图代理**：内置酒馆兼容的 `/api/backends/chat-completions/*` 与 `/proxy/*` 转发，支持独立副模型与生图。
- **电脑 / 手机跨端同步**：动态探测局域网 IP，支持同 Wi-Fi 下手机浏览器直连完整 IGS 舞台，自动同步配置与素材链接。

## 安装步骤

1. **下载本仓库**，放到 Antigravity 插件目录：
   - Windows：`%USERPROFILE%\.gemini\config\plugins\igs-stage`
   - macOS / Linux：`~/.gemini/config/plugins/igs-stage`
2. **安装依赖**（需要 Node.js 18+）：
   ```bash
   cd igs-stage
   npm install
   ```
3. **在 Antigravity 中启用**：重启 Antigravity 或在插件管理器中启用 `igs-stage`（显示名：**IGS 演出舞台**）。

## 使用方式

### 电脑端
- 在任意对话右侧栏打开 **「IGS 舞台」** 面板，选择对话后点击 **「外部浏览器」**（或用 Antigravity 内置浏览器访问 `http://127.0.0.1:17420/`）。
- 在对话里对 AI 说明使用 IGS 舞台即可同步演进剧情；点击舞台选项或输入回复会自动送回当前对话。

### 手机端（同一 Wi-Fi）
1. Windows 需先用管理员权限放行 `17420` 端口入站（仅需执行一次）：
   ```powershell
   netsh advfirewall firewall add rule name="IGS Stage 17420" dir=in action=allow protocol=TCP localport=17420
   ```
2. 若手机开启了代理/梯子，请开启**绕过局域网（Bypass LAN）**。
3. 在手机 Antigravity 中打开 **「IGS 舞台」** 面板，点击 **「外部浏览器」** 或 **「复制地址」** 即可访问电脑端的完整 IGS 舞台（`http://<电脑局域网IP>:17420/stage`）。

## 可选环境变量

| 变量名 | 说明 |
| :--- | :--- |
| `IGS_STAGE_DIST` | 可选：指向本地完整 IGS `app/dist` 目录（默认使用插件内置 `igs-dist`） |
| `IGS_STAGE_WORKSPACE` | 可选：额外扫描指定工作区下的 `存档/` 目录 |
| `IGS_STAGE_PORT` | 可选：自定义本地桥接端口（默认 `17420`） |
