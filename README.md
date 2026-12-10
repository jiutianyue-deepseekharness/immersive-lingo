# 沉浸译 · ImmersiveLingo

<img src="src/icons/icon128.png" width="76" align="right" alt="ImmersiveLingo 图标">

在网页原文下方直接插入译文，保留原文、段落位置与页面结构。面向 Chrome / Edge 的 Manifest V3 扩展，**滚动到可见区域才翻译**，不会一次性把所有段落发出去；同时支持 **Google / Microsoft 免费翻译**，以及 **OpenCode Go、Kimi Code、GLM Coding Plan** 等 Token Plan 和任意 OpenAI / Anthropic 兼容端点。

每个连接可以独立保存 **API Key、Base URL、接口协议、模型 ID 和自定义请求头**，在同一个扩展里切换不同套餐和模型。

> **使用前请阅读**：部分 Token Plan 的订阅条款只允许在官方客户端或编程工具中使用，可能不允许浏览器扩展。请自行确认你使用的套餐条款；本项目只提供技术实现，不构成合规建议。

---

## 功能

- **按视口懒加载**：只翻译当前屏幕附近（含约一屏预加载）的段落，向下滚动时再继续翻译；已经翻译过的块不会重复请求，长文打开更快、更省 token。
- **沉浸式正文翻译**：按标题、段落、列表项等块级元素切分，把译文插在原文下方；原 HTML 与代码块保持不动。混合了 `<a>`、`<strong>` 等行内标签的段落会作为整体翻译，不拆碎。
- **只翻译正文与页面内导航**：优先定位 `article` / `main` 正文，并把页面内的设置侧栏、文档目录一起翻译；短的侧栏/目录条目优先把译文接在原文同一行，图标菜单等窄栏会把译文排在标签下方，避免逐字换行。跳过 GitHub 文件表格、全站顶栏/页脚、菜单等页面框架，避免表格逐格重复插入译文。
- **免费翻译可选**：内置 Google 免费翻译、Microsoft 免费翻译，不需要 API Key 和模型，选中即可用；也可随时切换回 Token Plan 或自定义模型。
- **多连接与多模型**：可以添加多个服务，分别配置 Key 和模型，并随时切换“当前方案”。
- **弹窗内快速切换**：点击当前方案卡片，可直接选择已保存的连接和该连接下的模型，不需要打开设置页；切换后从下一段开始生效。
- **Token Plan 预设**：OpenCode Go、OpenCode Console（按量）、Kimi Code、GLM Coding Plan，以及 DeepSeek、OpenAI、Anthropic、Gemini、OpenRouter、Moonshot、智谱、阿里云百炼、SiliconFlow、Groq、Ollama 和自定义端点。
- **模型选择**：支持从服务商 `/models` 接口拉取候选模型，也支持手动填写模型 ID；每个连接独立保存。
- **连接自检**：保存前可“测试连接”，直接显示延迟、返回模型和示例译文，便于定位 Key、端点或模型错误。
- **翻译控制**：开始、暂停、继续、还原原文、失败块重试；扩展弹窗内显示当前页进度。
- **翻译过程提示**：每个已排队的段落先显示一个轻量的小转圈和“翻译中…”，后端返回后原位替换成译文；不使用闪烁的骨架屏干扰阅读。
- **自动翻译**：可为所有站点开启自动翻译；支持“跳过与目标语言相同的页面”。
- **动态页面**：监听单页应用新增的正文，以及展开/切换后才显示的侧栏、设置面板，继续补翻（默认开启，可在设置中关闭）。
- **选中文本翻译**：选中文字后出现悬浮按钮/译文卡片，也可使用右键菜单；卡片内可切换连接和模型，多行文本会保留段落与换行。
- **快捷键**：`Alt+T` 翻译或还原当前页（可在 `chrome://extensions/shortcuts` 修改）。
- **站点排除**：按域名排除不需要翻译的站点，支持 `example.com`、`*.example.com` 等写法。
- **本地优先**：不经过任何中转服务器，不收集遥测；Key 只保存在本机浏览器存储中。

---

## 安装

### 方式一：使用已打包版本

> 源码仓库不包含 `dist/` 和 zip 构建产物；发布包请从仓库的 **Releases** 页面下载，或按方式二自行构建。

1. 解压 `immersive-lingo-chrome-v0.2.5.zip`，得到扩展目录（内含 `manifest.json`）。
2. 打开 `chrome://extensions`（Edge 为 `edge://extensions`）。
3. 打开右上角 **开发者模式**。
4. 点击 **加载已解压的扩展程序**，选择解压后的目录（从源码构建时为 `dist/`）。
5. 把“沉浸译”固定到工具栏，点击图标打开设置入口。

> Chrome 109+ / Edge 109+。不建议直接拖入 zip；Chrome 需要的是解压后的目录。

### 方式二：从源码构建

需要 Node.js 18+，项目本身没有运行时依赖。

```bash
cd immersive-lingo
npm run build
```

构建会先运行 `scripts/check.mjs` 做 manifest/文件完整性检查，然后生成：

- `dist/`：可直接“加载已解压的扩展程序”的目录
- `immersive-lingo-chrome-v0.2.5.zip`：分发包

在扩展管理页加载 `dist/` 即可。修改源码后重新执行 `npm run build`，再在扩展卡片上点一次“重新加载”。

---

## 免费翻译（无需 Key）

如果只想快速试一下，可以完全不配置模型：

1. 打开 **连接与模型**，点击 **添加连接**。
2. 在“免费”分组选择 **Google 免费翻译** 或 **Microsoft 免费翻译**。
3. 点击 **保存更改**。新添加的连接会自动成为当前方案（如果原来的当前方案还没有配置好）；也可以随时在列表里点 **设为当前**。
4. 打开英文网页，点击扩展图标里的 **翻译此页**。

免费模式不需要 API Key 和模型 ID。Google 接口在部分地区需要代理；Microsoft 接口通常可直接访问。两种都是公开网页接口，可能被限流或调整，不适合大量、长期或商业使用；需要稳定服务时请切换到自己的 Token Plan 或 API。

---

## 快速配置 Token Plan

以 OpenCode Go 为例：

1. 打开扩展的 **连接与模型** 页，点击 **添加连接**。
2. 选择 **OpenCode Go** 预设。Base URL 已预填：
   `https://opencode.ai/inference/go/openai/v1`
3. 粘贴你的 OpenCode API Key。扩展会在请求中自动带上稳定的 `x-opencode-session` 请求头（该套餐要求）。
4. 点击 **拉取模型**，从列表中选择模型；如果服务商不提供 `/models`，直接手动填写模型 ID。
5. 点击 **测试连接**，确认返回“连接成功”和示例译文。
6. 点击 **保存更改**；如果这是你唯一的连接，它会自动成为当前方案。多连接时可在卡片上点 **设为当前**。

Kimi Code、GLM Coding Plan 的操作相同：选择预设、填 Key、填写或拉取模型、测试、保存。

### 常用预设

| 预设 | 协议 | Base URL | 说明 |
| --- | --- | --- | --- |
| OpenCode Go | OpenAI | `https://opencode.ai/inference/go/openai/v1` | 订阅制；需要 `x-opencode-session`，扩展自动添加 |
| OpenCode Console（按量） | OpenAI | `https://opencode.ai/inference/openai/v1` | 按量计费网关，一个 Key 可调用多个模型 |
| Kimi Code 会员套餐 | OpenAI | `https://api.kimi.com/coding/v1` | 常见模型 ID：`k3.1-pro`、`k3`、`kimi-for-coding` 等 |
| GLM Coding Plan | OpenAI | `https://api.z.ai/api/coding/paas/v4` | 常见模型 ID：`glm-5.4`、`glm-5.3` 等 |
| DeepSeek | OpenAI | `https://api.deepseek.com/v1` | `deepseek-chat`、`deepseek-reasoner` |
| OpenAI | OpenAI | `https://api.openai.com/v1` | 官方 API |
| Anthropic Claude | Anthropic Messages | `https://api.anthropic.com/v1` | 自动添加浏览器直连所需请求头 |
| Google Gemini | OpenAI 兼容 | `https://generativelanguage.googleapis.com/v1beta/openai` | 使用 Gemini 的 OpenAI 兼容层 |
| OpenRouter | OpenAI | `https://openrouter.ai/api/v1` | 一个 Key 聚合大量模型 |
| Moonshot / Kimi 开放平台 | OpenAI | `https://api.moonshot.cn/v1` | 按量 API，与 Kimi Code 套餐不同 |
| 智谱 GLM 开放平台 | OpenAI | `https://open.bigmodel.cn/api/paas/v4` | 按量 API |
| 阿里云百炼 / Qwen | OpenAI | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` 等 |
| SiliconFlow | OpenAI | `https://api.siliconflow.cn/v1` | 硅基流动 |
| Groq | OpenAI | `https://api.groq.com/openai/v1` | 低延迟推理 |
| Ollama（本地） | OpenAI | `http://localhost:11434/v1` | 本地模型，Key 可留空 |
| 自定义 | OpenAI / Anthropic | 自填 | 兼容 One-API、New API、公司内网网关等 |

模型 ID 会随服务商调整，表中只列常见值；请以服务商控制台或 `/models` 返回为准。

### 自定义请求头

“高级选项”里可以添加自定义请求头，适合需要额外路由头的企业网关。请求头只保存在本机，并且不会下发给网页内容脚本；但请避免把无关的长期密钥放进请求头。

---

## 使用

### 整页翻译（按视口懒加载）

1. 打开一个普通网页（`http://` / `https://`，或手动允许的文件网址）。
2. 点击工具栏图标，选择目标语言，点 **翻译此页**。
3. 扩展先翻译当前屏幕附近约一屏的段落；向下滚动时，进入视野的段落会自动继续翻译。译文插在原文下方，已经翻译过的段落不会重复请求。
4. 扩展弹窗显示当前页已完成/失败数量；再次点击可暂停，点 **还原原文** 会移除所有译文，不刷新页面。

快捷键 `Alt+T` 可直接翻译/还原当前页。

### 选中文本翻译

选中一段文字后会出现悬浮按钮；点击后在原文旁显示译文卡片，可关闭。也可以在右键菜单选择 **沉浸译：翻译选中文本**。

卡片顶部可以直接切换 **连接** 和 **模型**，只影响这一次选中翻译，不会改动你在设置页保存的当前方案。多行文本会按原文的段落、空行和列表缩进逐行翻译，并在卡片里保持对应格式；单行文本仍走单条翻译请求。

### 翻译设置

- **目标语言**：简体中文、繁體中文、English、日本語、한국어、Français、Deutsch、Español、Русский、Português、Italiano、العربية、हिन्दी、ไทย、Tiếng Việt、Bahasa Indonesia、Türkçe、Nederlands、Polski、Українська、فارسی、עברית。
- **跳过同语言页面**：页面声明语言与目标语言一致时，不自动翻译。
- **动态内容**：适合无限滚动、单页应用；会增加请求量，默认关闭。
- **批大小 / 并发**：网络不稳定或遇到 429 时，调低并发、增大批大小通常更稳。
- **译文样式**：沉浸无标记、虚线下划线或浅色底。默认的“沉浸无标记”不再显示左边框和背景，减少突兀感。
- **翻译页面侧栏**：默认开启。只翻译位于正文区域内的设置/目录侧栏；GitHub 全站顶栏、页脚和下拉菜单不会被翻译。遇到误翻可在设置里关闭。
- **术语表**：每行 `原文=译文`，会随翻译请求一起发送。
- **自定义提示词**：补充语气、术语或格式要求。

### 网站排除

在 **网站排除** 页按行填写域名：

```text
example.com
*.example.com
mail.google.com
```

匹配的站点不会自动翻译，也不会注入翻译结果；仍可从扩展弹窗手动操作（以实际页面提示为准）。修改后自动保存。

---

## 权限与隐私

| 权限 | 用途 |
| --- | --- |
| `storage` | 在本机保存连接、Key、翻译设置和站点排除规则 |
| `tabs` | 查询当前标签页、向内容脚本发送翻译指令、显示页面状态 |
| `scripting` | 在扩展安装前已打开的页面上补注入内容脚本 |
| `contextMenus` | 右键翻译页面 / 选中文本 / 还原 |
| `host_permissions: <all_urls>` | 内容脚本需要运行在网页上；后台需要直接请求你配置的任意模型端点 |

隐私说明：

- Key 保存在 `chrome.storage.local`，扩展将存储访问级别限制为可信上下文（`TRUSTED_CONTEXTS`）。
- 下发给网页内容脚本的配置会移除 `apiKey` 和自定义请求头，只保留端点、模型、语言等非敏感字段。
- 翻译请求由扩展的后台 Service Worker 直接发往你选择的服务商，不经过本项目的中转服务器。
- 本项目不包含统计、埋点或远程配置；扩展不会把 Key 或页面内容发送给除所选模型服务商之外的第三方。
- 浏览器同步、备份软件、其他拥有你操作系统账户权限的程序仍可能读取本地浏览器数据，请自行保护设备。

---

## 常见问题

**401 / 403：Key 无效或没有权限**
检查 Key 是否过期、是否属于对应套餐；Kimi Code / GLM Coding 的 Key 与开放平台按量 Key 通常不通用。

**404：端点或模型不存在**
Base URL 必须包含服务商要求的版本段（通常是 `/v1`）。先点“拉取模型”，确认接口可达；再核对模型 ID 的拼写和大小写。

**429：请求过多**
调低并发、增大批大小，或稍后重试。套餐限流由服务商决定，扩展无法绕过。

**页面提示“此页不可用 / 无法注入”**
`chrome://`、扩展页、应用商店、PDF 内置查看器等页面禁止内容脚本。普通网页请刷新一次再试；`file://` 页面需要在扩展详情里打开“允许访问文件网址”。

**译文没有出现**
确认当前方案有模型且 Key 已保存，先点“测试连接”。如果页面本身是目标语言，检查是否开启了“跳过同语言页面”。

**Google / Microsoft 整页翻译全部失败（旧版）**
0.2.0 及更早版本的免费接口批量结果解析有 bug，会显示“模型未返回该段译文”。升级到 0.2.1 并重新加载扩展即可；如果个别段落仍失败，点击该段译文可查看具体错误。

**Kimi / GLM 拉取模型失败**
部分套餐不提供 `/models` 接口，这是正常的；手动填写模型 ID 后直接测试连接即可。

**换模型后仍用旧模型**
每个连接独立保存模型；确认你修改的是“当前方案”对应的连接，并点了“保存更改”。

---

## 开发

```text
src/
  manifest.json
  shared/providers.js       预设服务、默认模型、端点
  shared/core.js            设置归一化、请求构造、响应解析、错误处理
  background/service-worker.js  配置存储、模型请求、翻译调度、菜单/快捷键
  content/content.js        正文提取、译文插入、悬浮卡片、动态内容
  content/content.css       页面内译文与悬浮 UI 样式
  popup/                    工具栏弹窗
  options/                  连接与翻译设置页
  icons/                    扩展图标
scripts/
  check.mjs                  manifest/文件/语法检查
  build.mjs                  生成 dist 与 zip
tests/
  core.test.mjs              Node 原生测试
```

常用命令：

```bash
npm test        # 核心逻辑单元测试
npm run check   # 源文件与 manifest 完整性检查
npm run build   # 生成 dist/ 和 zip
```

架构简述：内容脚本负责提取块级文本并插入译文；Service Worker 负责读取配置、按批请求模型、解析译文并回传；弹窗和设置页只通过 `chrome.runtime` 消息访问配置，不直接持有页面内容。请求协议在 `src/shared/core.js` 中统一构造，新增服务商时优先添加 `providers.js` 预设。

---

## 已知限制

- 只翻译顶层文档，暂不进入 iframe。
- 只翻译进入视口附近的内容；页面很长时需要边滚动边翻译，不会在点击后立刻翻完所有段落。
- 代码块、行内代码和表单控件会被跳过；含行内代码的段落只翻译可见文字部分。
- 复杂布局（表格、绝对定位、Canvas 渲染文本）可能无法获得理想的插入位置。
- Google / Microsoft 免费接口是公开网页接口，可能限流、需要代理或随时调整；不保证长期可用。
- 扩展不会绕过服务商的地区限制、套餐限制或风控。
- 浏览器扩展直连模型端点，仍可能受到服务商 CORS、UA 或条款限制；这不是扩展可以修复的问题。

---

## License

[MIT](LICENSE)
