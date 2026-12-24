# Neon Reader — Gemini 4 Neon 英文阅读 Chrome 插件

一个专为英文技术文章阅读打造的 Chrome 插件，通过轻量级本地 Python 桥接服务直接复用本机已登录的 **Antigravity CLI (`agy`)** 与 **Gemini 4 Neon** 模型（免配 API Key）。

## 核心功能

1. **主动点击翻译 · 一键切换中英文**
   - **绝不自动翻译**：打开网页保持原样，仅在你主动点击翻译（右下角悬浮按钮 / 工具栏弹窗 / `Alt+T` / 页面右键菜单）后才开始翻译。
   - **视口优先流式翻译**：优先翻译当前屏幕可见段落，分批并发、逐段流式上屏，跳过代码块/公式/导航栏。
   - **零延迟一键切换**：翻译完成后，可随时一键在 **「英文原文 / 双语对照 / 仅译文」** 之间瞬切（0 次额外模型调用）。

2. **划词右键 · 技术要点深度讲解**
   - 选中文章中任意技术名词或短语 → **右键点击** → 选择 **`✨ 用 Gemini Neon 讲解「xxx」技术要点`**。
   - 自动捕获当前段落上下文 + 文章标题，在**被查询词旁边**弹出浅色明亮卡片（大字号、不破坏原网页排版，支持标题栏拖动、右下角调大小、`Esc` 关闭）。
   - 流式输出结构化中文 Markdown 讲解（核心定义 / 底层原理 / 本文上下文作用 / 关键对比与工程要点），支持 **Low / Medium / High** 档位切换、一键复制 Markdown、历史术语切换与 **多轮继续追问**。

## 目录结构

```text
neon-reader-extension/
├── bridge/
│   ├── server.py                   # 纯标准库 Python 3 本地 HTTP/SSE 桥接（仅监听 127.0.0.1:18765）
│   ├── start_bridge.sh             # 启动 / 停止 / 状态查看脚本
│   └── neon-reader-bridge.service  # 可选 systemd --user 开机自启配置
└── extension/
    ├── manifest.json               # Chrome Manifest V3 清单
    ├── background.js               # Service Worker（右键菜单、SSE 流代理）
    ├── content.js / content.css    # 正文提取、双语切换、悬浮控制条、技术讲解抽屉
    ├── popup.html / js / css       # 工具栏弹窗与模型设置
    └── icons/                      # 插件图标
```

## 安装与使用

### 1. 启动本地桥接服务

```bash
~/neon-reader-extension/bridge/start_bridge.sh start
~/neon-reader-extension/bridge/start_bridge.sh status
```

如需开机自动启动（systemd 用户服务）：

```bash
mkdir -p ~/.config/systemd/user
cp ~/neon-reader-extension/bridge/neon-reader-bridge.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now neon-reader-bridge.service
```

### 2. 在 Chrome 中加载插件

1. 打开 Chrome，地址栏输入 `chrome://extensions/`
2. 打开右上角 **「开发者模式」**
3. 点击 **「加载已解压的扩展程序」**
4. 选择目录：`~/neon-reader-extension/extension`
5. 建议点击工具栏拼图图标将 **Neon Reader** 固定到工具栏

### 3. 日常使用方式

- **翻译页面**：点击右下角 `译 翻译` 浮标、点击工具栏图标、或按快捷键 `Alt+T`。
- **一键切换中英文**：翻译后点击浮标或弹窗上的 `原文 | 双语 | 译文`，或再次按 `Alt+T`。
- **技术要点讲解**：在英文文章里选中任意术语（如 `KV Cache`、`RoPE`、`FlashAttention`），右键点击 **`✨ 用 Gemini Neon 讲解「...」技术要点`**，右侧抽屉将实时流式讲解并支持底部继续追问。
