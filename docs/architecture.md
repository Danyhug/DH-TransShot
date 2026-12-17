# 整体架构

## 概述

DH-TransShot 是截屏+翻译二合一桌面工具，采用 Tauri v2 多窗口架构，后端 Rust 处理截图/OCR/翻译，前端 React 负责 UI 交互。

## 技术栈

| 层 | 技术 |
|---|---|
| 后端运行时 | Rust + Tauri v2 + Tokio |
| 前端框架 | React 19 + TypeScript |
| 样式 | Tailwind CSS v4 + CSS 变量主题 |
| 状态管理 | Zustand（前端）/ Mutex\<T\>（后端） |
| 截图 | macOS：ScreenCaptureKit（`objc2`，回退 Core Graphics）；Windows：xcap crate |
| OCR | 视觉大模型（OpenAI 兼容 API） |
| 翻译 | OpenAI 兼容 Chat Completions API |
| 构建 | Vite 多入口 + Cargo |
| 包管理 | pnpm |

## 多窗口架构

```
┌─────────────────────────────────┐
│  主窗口 (index.html)            │
│  常驻 · 400×420 · 无边框        │
│  翻译面板 + 顶部工具栏           │
└──┬────────────┬────────────┬────┘
   │            │            │  Tauri 事件系统 / 命令
   │            │            │
┌──▼──────────┐ │ ┌──────────▼───────────────┐
│ 截图覆盖层   │ │ │ 设置窗口 (settings.html) │
│(screenshot) │ │ │ 居中 720×540 · 无边框    │
│ 动态创建/销毁│ │ │ 左侧导航 + 分区内容      │
│ 全屏 · 置顶  │ │ └──────────────────────────┘
└─────────────┘ │
      ┌─────────▼──────────────┐
      │ 调试日志 (debug.html)  │
      │ 吸附主窗口右侧 · 360px │
      └────────────────────────┘
```

- **主窗口**：应用启动即存在，承载翻译面板和工具栏
- **截图覆盖层**：由 `start_region_select` 命令动态创建，用户选区完成或按 ESC 后销毁；多显示器时每块屏各一个
- **设置窗口**：`openSettingsWindow()` 创建的居中独立窗口（`lib/windowUtils.ts` 的 `openCenteredWindow`），打开期间挂起全局快捷键
- **调试日志窗口**：`openDebugWindow()` 创建，吸附在主窗口右侧（`openDockedWindow`）
- Vite 配置了 `index.html` / `screenshot.html` / `settings.html` / `debug.html` 四入口构建

> **销毁窗口一律走 `window_lifecycle`**：macOS 上直接 `close()` 一个还活着的 webview，WebKit 的 display link 可能访问已经释放的滚动树，偶发把整个 App 打崩（栈上没有任何本项目的帧）。统一封装是先 `hide()` 让帧、再 `close()`，详见 [backend/window_lifecycle.md](backend/window_lifecycle.md)。

## 事件系统

窗口间通过 Tauri 事件系统（`emit` / `listen`）通信：

| 事件名 | 方向 | 载荷 | 用途 |
|--------|------|------|------|
| `region-selected` | 覆盖层 → 主窗口 | `{ x, y, width, height, mode, monitor_index, annotatedImage? }` | 传递选区坐标（物理像素）或标注后的图片 base64 |
| `close-all-overlays` | 覆盖层 → 后端 | — | 通知关闭所有覆盖层窗口 |
| `hotkey-action` | 后端 → 前端 | `string`（"screenshot"/"ocr_translate"/"clipboard_translate"） | 全局快捷键触发 |
| `tray-action` | 后端 → 前端 | `string`（同上） | 托盘菜单触发 |
| `settings-saved` | 设置窗口 → 主窗口 | — | 设置保存后通知主窗口重载配置 |

> 朗读的**音频数据完全不经过前端**：`speak_text` 合成后直接把 PCM 送进操作系统输出设备，IPC Channel 上只回传一条 `{event:"start"}`。这样窗口隐藏（本项目失焦即隐藏）不会影响播放——播放放在 WebView 里时，WebKit 会在窗口被遮挡后让 `AudioContext` 空转渲染，日志一切正常却一声不响。详见 [backend/audio.md](backend/audio.md)。

## 核心工作流

### 区域截图（Alt+A / ⌥A）

```
快捷键触发
  → hotkey.rs emit("hotkey-action", "screenshot")
  → App.tsx handleAction("screenshot")
  → useScreenshot.startRegion("screenshot")
  → commands/screenshot.rs start_region_select()
    → capture_full() 冻结屏幕
    → 存入 AppState.frozen_screenshot
    → 创建覆盖层窗口
  → ScreenshotOverlay 显示冻结截图，用户拖拽选区（悬停展示 HEX 色值，按 C 复制）
  → 选区完成 → 进入标注阶段（前端裁切 + canvas 标注工具栏）
  → 用户标注（矩形/箭头/画笔/文字）→ 确认
  → emit("region-selected") 传递 annotatedImage（base64），关闭覆盖层
  → App.tsx 监听 region-selected (mode="screenshot")
    → 若 annotatedImage 存在：copyImageToClipboard(annotatedImage)
    → 否则：captureRegion(monitor_index, x, y, width, height) → copyImageToClipboard
    → 主窗口不弹出
```

### 区域翻译（Alt+S / ⌥S）

```
快捷键触发
  → hotkey.rs emit("hotkey-action", "ocr_translate")
  → App.tsx handleAction("ocr_translate")
  → useScreenshot.startRegion("ocr_translate")
  → commands/screenshot.rs start_region_select()
    → capture_full() 冻结屏幕
    → 存入 AppState.frozen_screenshot
    → 创建覆盖层窗口
  → ScreenshotOverlay 显示冻结截图，用户拖拽选区
  → emit("region-selected") 传递物理像素坐标 + mode，关闭覆盖层
  → App.tsx 监听 region-selected (mode="ocr_translate")
    → captureRegion(monitor_index, x, y, width, height) 裁切图片
    → captureAndOcr(monitor_index, x, y, width, height, sourceLang) 裁切+OCR 识别
    → setSourceText() 填入源文本
    → translate() 执行翻译
    → 主窗口恢复位置 + show + focus
```

### 翻译选中文本（Alt+Q / ⌥Q）

```
快捷键触发
  → hotkey.rs emit("hotkey-action", "clipboard_translate")
  → App.tsx handleAction("clipboard_translate")
  → handleSelectedTextTranslate()
    → readSelectedText()
      → macOS: 检查辅助功能权限，未授权 → 触发系统授权框并返回错误，主窗口显示提示
      → 优先: 原生 AX API 读取选中文字 (AXSelectedText)
      → 回退: 保存剪贴板 → 模拟 Cmd/Ctrl+C → 读取 → 恢复原剪贴板
    → setSourceText() 填入源文本
    → 主窗口 show + focus
    → translate() 执行翻译
```

### 翻译剪贴板内容（标题栏按钮）

```
标题栏按钮点击
  → TitleBar onClipboardTranslate
  → App.tsx handleClipboardTranslate()
    → readClipboard() 直接读取剪贴板文本
    → setSourceText() 填入源文本
    → translate() 执行翻译
```

## DPI 处理

xcap / ScreenCaptureKit 返回**物理像素**，前端使用**逻辑像素**。

- 覆盖层窗口：后端获取 `monitor.scale_factor()`，用物理尺寸除以缩放因子计算逻辑尺寸创建窗口
- 选区坐标：前端 `ScreenshotOverlay` 在 emit 时按冻结截图实际像素尺寸与覆盖层 CSS 尺寸比例转为物理像素
- 尺寸指示器：显示物理像素尺寸（逻辑尺寸 × 冻结截图/覆盖层比例）

## 后端状态管理

`AppState` 通过 `tauri::manage()` 注册为全局状态，所有 Tauri 命令通过 `State<AppState>` 访问：

```rust
pub struct AppState {
    pub settings: Mutex<Settings>,                  // 用户配置
    pub frozen_screenshots: Mutex<Vec<String>>,     // 区域选择期间逐显示器冻结的截图
    pub frozen_mode: Mutex<String>,                 // 区域选择模式
    pub frozen_window_rects: Mutex<serde_json::Value>, // 冻结的窗口矩形列表
    pub frozen_monitors: Mutex<Vec<MonitorInfo>>,   // 冻结的显示器信息列表
    pub tts_cache: Mutex<TtsCache>,                 // TTS 内存缓存
    pub http_client: reqwest::Client,               // 共享 HTTP 客户端（连接池复用）
    pub audio: audio::AudioOutput,                  // 本地音频输出（朗读播放）
}
```

`Settings` 包含三个 `ServiceConfig`（translation / ocr / tts），每个服务独立配置 model 和 extra（自定义 JSON 参数），并可挂多个 `ExtraProvider`（各带 base_url / api_key / model / extra，留空字段回退到全局或服务级共享值）。命令层统一用 `ServiceConfig::resolved()` 拿到当前生效的四元组，详见 [docs/backend/config.md](backend/config.md)。

## 环境变量

敏感配置（API Key 等）通过项目根目录的 `.env` 文件管理，启动时由 `dotenvy` 加载：

```
DEFAULT_BASE_URL=https://api.siliconflow.cn
DEFAULT_API_KEY=sk-your-api-key
```

base_url 和 api_key 由所有服务（翻译/OCR/TTS）共用作为默认值，各服务的 model 有独立的硬编码默认值。

- `.env` — 真实开发配置（`.gitignore` 排除，不提交）
- `.env.test` — 测试用占位配置（提交到仓库）

加载优先级：持久化配置（settings.json）> `.env` 默认值

## 前端状态管理

三个 Zustand store 管理前端状态：

- `translationStore`：源文本、翻译结果、语言选择、翻译状态
- `settingsStore`：服务配置（翻译/OCR/TTS 各自的 model/extra）、设置窗口管理
- `logStore`：日志条目列表、调试窗口管理、`appLog` 辅助函数

## 模块依赖关系总览

```
lib.rs（入口）
  ├── api_client.rs（共享 HTTP 客户端）
  ├── commands/（Tauri 命令层 - RPC 接口）
  │     ├── screenshot → screenshot/capture
  │     ├── ocr → ocr/ + api_client
  │     ├── translation → translation/openai_compat + api_client
  │     ├── settings → config/settings
  │     ├── clipboard
  │     └── tts → tts/（合成）+ audio/（播放）
  ├── config/（应用状态 + 配置结构体）
  ├── tts/（TTS 语音合成）
  ├── audio/（本地音频输出 - rodio/cpal）
  ├── win_input.rs（Windows：按键状态查询、SendInput 模拟 Ctrl+C、屏蔽 Alt 菜单激活）
  ├── window_lifecycle.rs（窗口销毁「先隐藏让帧再关闭」，避免 WebKit display link 野指针）
  ├── tray.rs（系统托盘 → emit 事件）
  └── hotkey.rs（全局快捷键 → emit 事件）

App.tsx（前端入口 - 事件编排）
  ├── hooks/（业务逻辑封装）
  │     ├── useScreenshot → lib/invoke
  │     └── useTranslation → stores + lib/invoke
  ├── stores/（Zustand 状态）
  │     ├── translationStore
  │     ├── settingsStore
  │     └── logStore
  ├── components/（UI 组件）
  └── lib/invoke（Tauri 命令调用封装）
```

## macOS 代码签名（开发环境）

macOS 的屏幕录制权限绑定到应用的代码签名。如果使用 ad-hoc 签名（`signingIdentity: "-"`），每次编译都会生成不同的签名，macOS 会认为是新应用，需要重新授权屏幕录制权限。

**解决方案：** 使用本地自签名代码签名证书，保持每次编译签名一致。

### 创建证书（仅需执行一次）

```bash
# 1. 生成私钥
openssl genrsa -out /tmp/dh-dev.key 2048

# 2. 创建证书配置
cat > /tmp/dh-dev.conf << 'EOF'
[req]
distinguished_name = req_dn
x509_extensions = codesign
prompt = no

[req_dn]
CN = DH-TransShot Dev

[codesign]
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
EOF

# 3. 生成自签名证书（有效期 10 年）
openssl req -new -x509 -key /tmp/dh-dev.key -out /tmp/dh-dev.crt -days 3650 -config /tmp/dh-dev.conf

# 4. 打包为 PKCS12（-legacy 兼容 macOS 钥匙串）
openssl pkcs12 -export -in /tmp/dh-dev.crt -inkey /tmp/dh-dev.key -out /tmp/dh-dev.p12 -passout pass:temp123 -legacy

# 5. 导入钥匙串
security import /tmp/dh-dev.p12 -k ~/Library/Keychains/login.keychain-db -T /usr/bin/codesign -P "temp123"

# 6. 设置证书为代码签名可信
security find-certificate -c "DH-TransShot Dev" -p ~/Library/Keychains/login.keychain-db > /tmp/dh-dev.pem
security add-trusted-cert -p codeSign -k ~/Library/Keychains/login.keychain-db /tmp/dh-dev.pem

# 7. 清理临时文件
rm -f /tmp/dh-dev.key /tmp/dh-dev.crt /tmp/dh-dev.conf /tmp/dh-dev.p12 /tmp/dh-dev.pem

# 8. 验证
security find-identity -v -p codesigning
# 应输出：1) ... "DH-TransShot Dev"
```

### Tauri 配置

`tauri.conf.json` 中 `bundle.macOS.signingIdentity` 设为证书名称：

```json
"macOS": {
  "signingIdentity": "DH-TransShot Dev"
}
```

### GitHub Actions 发版复用自签名证书

`.github/workflows/release.yml` 支持把本机这张自签名证书配置到仓库 Secrets，避免 CI 每次回退到 ad-hoc 签名（`'-'`）导致升级后 TCC 权限失效：

| Secret 名称 | 是否必填 | 说明 |
|---|---|---|
| `MACOS_SELF_SIGN_P12` | 必填 | 从钥匙串导出的 `.p12` 证书文件经 `base64` 编码后的字符串（单行） |
| `MACOS_SELF_SIGN_P12_PASSWORD` | 必填 | 导出 `.p12` 时设置的保护密码 |
| `MACOS_SIGNING_IDENTITY` | 可选 | 证书显示名，留空默认 `DH-TransShot Dev` |

> **为什么不直接用 Tauri 的 `APPLE_CERTIFICATE` 环境变量？**
> `tauri-macos-sign` 的 `Keychain::with_certificate` 只扫描 Apple 官方前缀证书（如 `Developer ID Application:` / `Apple Development:` 等）并要求证书带 `OU` 字段，遇到 `DH-TransShot Dev` 这类自签名证书会直接报错 `ResolveSigningIdentity`。因此工作流在独立步骤中用 `security` 手动导入临时钥匙串并加入用户钥匙串搜索列表，再仅设置 `APPLE_SIGNING_IDENTITY` 交给 `codesign`（`codesign` 签名不需要在 CI 上写入系统信任库；自签名证书在未信任时 `find-identity -v` 会报 `0 valid identities`，因此校验用不带 `-v` 的 `find-identity -p codesigning`）。
>
> 未配置上述 Secrets 时，工作流自动回退为 `APPLE_SIGNING_IDENTITY='-'`（ad-hoc 签名），不会阻断构建。

```bash
# 将从钥匙串导出的 .p12 转为单行 base64 并复制到剪贴板
base64 -i /path/to/DH-TransShot-Dev.p12 | tr -d '\n' | pbcopy
```

## 常用命令

```bash
pnpm tauri dev          # 开发模式运行
pnpm tauri build        # 构建生产版本
pnpm exec tsc --noEmit  # TypeScript 类型检查
pnpm exec vite build    # 仅构建前端
cargo check             # 仅检查 Rust 编译（需在 src-tauri/ 目录下）
```

## 构建产物

- macOS: `src-tauri/target/release/bundle/macos/DH-TransShot.app`
- DMG: `src-tauri/target/release/bundle/dmg/DH-TransShot_0.1.10_aarch64.dmg`
