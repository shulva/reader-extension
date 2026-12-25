# AI Reader — 多模型英文双语阅读与图表/技术深度讲解 Chrome 插件

一个专为英文技术文章与论文阅读打造的 Chrome 插件，通过轻量级本地 Python 桥接服务直接复用本机已登录的 **Antigravity CLI (`agy`)**（Gemini / Claude 等全量模型）与 **Codex CLI (`codex`)**（GPT 全量模型），免配 API Key，两个后端的所有模型均可自由选择与随时切换。

## 核心功能

1. **双后端 · 全量模型自由选择**
   - 自动发现本机 **Antigravity (`agy models`)** 与 **Codex (`~/.codex/models_cache.json`)** 下的全部可用模型。
   - 翻译模型与讲解模型可分别自由指定；阅读过程中也可以在讲解卡片顶部随时切换模型重讲或继续追问。

2. **主动点击翻译 · 一键切换中英文**
   - **绝不自动翻译**：打开网页保持原样，仅在你主动点击翻译（右下角悬浮按钮 / 工具栏弹窗 / `Alt+T` / 页面右键菜单）后才开始翻译。
   - **视口优先流式翻译**：优先翻译当前屏幕可见段落，分批并发、逐段流式上屏，跳过代码块/公式/导航栏。
   - **零延迟一键切换**：翻译完成后，可随时一键在 **「英文原文 / 双语对照 / 仅译文」** 之间瞬切（0 次额外模型调用）。

3. **划词右键 · 技术要点深度讲解**
   - 选中文章中任意技术名词或短语 → **右键点击** → 选择 **`✨ 用 AI Reader 讲解「xxx」技术要点`**。
   - 自动捕获当前段落上下文 + 文章标题，在**被查询词旁边**弹出浅色明亮卡片（大字号、不破坏原网页排版，支持标题栏拖动、右下角调大小、`Esc` 关闭）。
   - 支持长思考 SSE 心跳保活、一键复制 Markdown、历史术语切换与 **多轮继续追问**。

4. **网页图片与框选图表多模态讲解**
   - **右键图片直接讲解**：对任意 `<img>` 右键 → **`🖼️ 用 AI Reader 讲解这张图`**，自动提取图片、图注与周围段落上下文。
   - **框选区域截屏讲解**（兼容 SVG / Canvas / 公式 / 多图对比）：右键页面或点击工具栏弹窗里的 **「✂️ 框选网页图片 / 图表让 AI 讲解」** 拖拽框选任意区域，自动高清裁剪并讲解，卡片内支持点击放大预览与多轮追问。

## 本地桥接接口

本地桥接服务监听 `http://127.0.0.1:18765`：
- `GET /health`：返回 `agy` / `codex` 双后端状态与动态模型目录 `model_catalog`
- `GET /api/models`（支持 `?refresh=1`）：返回全部可用模型列表
- `POST /api/translate-stream`、`POST /api/translate`、`POST /api/explain`、`POST /api/explain-image`：统一接口，按 `model`（如 `agy:claude-sonnet-5-5-medium`、`codex:gpt-6.3-astra@medium`）或 `backend` 自动路由
- `POST /api/gpt/*`、`POST /api/agy/*`：显式指定后端的对称快捷端点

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
5. 建议点击工具栏拼图图标将 **AI Reader** 固定到工具栏
