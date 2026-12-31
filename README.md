# Petrel

<div align="center">

<img src="assets/branding/petrel-icon.png" alt="Petrel" width="96">

</div>

基于 Electron、Vue 3 和 TypeScript 的桌面浏览器，使用 Chromium 渲染网页，提供标签页、书签管理、下载管理、历史记录、密码管理、AI 翻译、搜索与 AI 引擎以及内置常驻助手“海燕”。提供简体中文与英文界面，并支持自动检查更新。支持 Windows x64、macOS（x64 / arm64）和 Linux x64 安装包构建配置。

## 功能

- 标签页：新建、复制、固定、静音、恢复关闭的标签页，切换标签页（`Ctrl+Tab`、`Ctrl+1`–`9`），以及前进、后退、缩放和页内查找；支持无痕标签页（`Ctrl+Shift+N`），不记录浏览历史、不保存网站图标与密码，关闭最后一个无痕标签页后清除临时会话数据。
- 地址栏：输入网址或搜索内容，提供书签、历史记录和内置页面建议，并可切换搜索与 AI 引擎。
- 搜索与 AI 引擎：内置 Google、Bing 搜索与 ChatGPT、DeepSeek、豆包 AI 引擎，支持添加自定义引擎（搜索地址使用 `{query}` 占位）、拖动排序、从地址栏菜单隐藏引擎和设置默认引擎；新标签页使用默认引擎搜索或提问，豆包会自动填入并发送问题。
- 广告过滤：基于 EasyList 与 EasyList China 规则拦截广告请求并隐藏广告元素，定期更新本地规则缓存；网页存在拦截记录时在地址栏右侧显示盾牌图标，点击可查看该网页的拦截数量和请求列表；可在设置中关闭广告过滤、选择内置规则、添加自定义规则列表并手动更新规则。
- 阅读模式：点击地址栏右侧的阅读按钮或按 `F9` 提取网页正文，隐藏广告和页面杂物，支持选择微软雅黑（默认）、宋体、黑体、楷体、仿宋等字体，调整字号、切换标准/更宽/更紧三档行距、切换配色和切换标准/宽版阅读宽度，按 `Esc` 或再次点击按钮退出。
- 海燕助手：常驻侧栏 AI 助手，通过 `F8` 或工具栏按钮打开，可控制浏览器设置、标签页、书签和历史记录，并读取、分析、操作当前网页；支持多模型切换、流式输出、历史对话与技能管理。详见下文“海燕助手”。
- 书签：文件夹管理、拖放排序、批量移动和删除、HTML 导入导出，以及书签栏显示设置。
- 网站图标：同步缺失的 favicon，并将图标保存到本地书签。
- 链接检查：检查所有目录中的书签，按正常、失效、待确认展示结果；确认后可一键清除失效链接。HTTP 404 和 410 归为失效，超时、访问受限和其他错误归为待确认。
- 下载：显示进度、速度和连接数；支持通过 aria2c 下载，失败时回退到 Chromium 下载。可在设置的“下载”分类中设置默认下载目录、是否每次下载前询问保存位置，以及 aria2c 可执行文件路径；下载面板右上角可直接跳转到该设置分类。下载记录会持久保存，支持暂停、继续、取消和移除。
- 历史记录：搜索、打开、删除记录，以及清空历史；搜索支持按时间范围筛选（15 分钟、1 小时、24 小时、7 天、4 周、全部时间），也可选择自定义起止日期；新标签页展示常用网站快捷入口。
- 密码：保存、查看、编辑和删除登录凭据，访问登录页面时提示保存，使用 Electron `safeStorage` 加密存储；支持自动填充：页面存在唯一匹配凭据时加载后自动填入，多凭据时聚焦登录框显示候选列表（支持方向键、回车选择），按可注册域名匹配（忽略子域、端口与路径差异，http 凭据可用于 https 页面，https 凭据不会填入 http 页面），注册和改密表单自动跳过；密码面板支持 CSV 导入导出（导出格式兼容 Chrome、Edge、Brave，导入兼容 Chrome、Edge、Brave、Firefox、Bitwarden 等 CSV，按站点与用户名去重，密码不同时更新，支持导入内网 HTTP 站点凭据）。
- AI 与翻译：可添加多个模型提供商，支持 OpenAI 兼容接口、Anthropic、Gemini 和 Ollama 协议；在翻译设置中选择翻译模型、目标语言和译文配色。在网页中将鼠标指向段落、按钮或菜单后单按 `Ctrl` 显示译文，再次单按收起。
- 字体：在设置中调整网页默认字号（极小、小、中、大、特大）以及标准、衬线、无衬线、等宽、数学五类字体族，修改后立即应用到已打开的网页。
- 外观：浅色、深色和跟随系统主题；书签栏可设置为始终显示或仅在空白页和开始页显示。
- 界面语言：支持简体中文与英文，默认跟随操作系统语言，可在设置中手动切换并立即生效。
- 隐私与浏览数据：地址栏站点信息面板可查看连接安全状态并删除当前网站数据；按 `Ctrl+Shift+Delete` 打开“删除浏览数据”，按时间范围清除浏览历史、下载记录、缓存、Cookie 和其他网站数据及已保存的密码。
- 默认浏览器：在 Windows 设置中将 Petrel 注册为默认浏览器候选，并打开系统“默认应用”设置；从系统链接启动时在当前窗口打开网页。macOS 和 Linux 暂不支持在应用内设置默认浏览器。
- 软件更新：在“关于”页面检查、下载并安装新版本；启动后及之后每 6 小时自动检查（可关闭）。更新下载优先使用已配置的 aria2c，不可用或失败时回退 Chromium 下载；Windows 静默安装后自动重启，macOS 和 Linux 会打开下载的安装包。

## 海燕助手

海燕是内置在浏览器侧栏中的常驻助手，通过工具栏的机器人图标或 `F8` 打开和关闭。

- 布局：侧栏可停靠在左侧或右侧，拖动分隔条调整宽度（280–680 像素，同时为网页保留至少 360 像素宽度）。停靠位置、宽度以及模型选择会被记住；停靠位置和单次对话的最大运行步数（默认 20，范围 1–100）也可在 `petrel://ai` 的“海燕 Agent”区域设置。
- 对话：按 `Enter` 发送，`Shift+Enter` 换行；回复支持流式输出、Markdown 渲染和代码语法高亮，工具调用会以可展开卡片显示步骤与结果，可随时停止生成。面板顶部显示当前网页上下文，并可随时切换模型、新建对话。
- 浏览器控制：读取浏览器状态，设置主题、界面语言、网页字体、广告拦截、书签栏显示和页面缩放；打开或关闭内置面板；新建、切换、关闭标签页及控制页面导航；添加、修改、删除和搜索书签，新建书签文件夹，移动书签或书签文件夹；搜索历史记录，并可按时间范围或网站清除历史记录。
- 网页操作：读取当前页面正文和带 `ref` 编号的可交互元素，按 `ref` 点击元素、输入文本、滚动页面、等待或执行页面脚本。
- 网络请求分析：运行期间按需通过 CDP 监听当前页面的 XHR/Fetch 请求，可按编号读取响应体（含状态码和响应头，敏感请求头已脱敏）。监听仅在助手运行期间开启，只能看到开启之后产生的请求。
- 技能：技能用于记录特定网站的操作方法，可限定适用站点（支持 `example.com`、`*.example.com`、`example.com/path`）并启用或停用；访问匹配站点时，海燕会自动参考对应技能。可在侧栏的技能管理面板中新建、编辑、删除技能，也可直接让海燕把操作步骤保存为技能。
- 历史记录：侧栏支持查看历史对话、重命名、删除和新建对话，保留最近 50 个对话。历史对话与技能使用系统加密能力保存在本地。

模型提供商需在 `petrel://ai` 中配置并启用，并在“海燕 Agent”区域选择默认模型；建议选择支持工具调用（Function Calling）的模型。海燕读取的网页内容和对话内容会发送到所选模型对应的接口。

## 本地开发

建议使用 Node.js 24 或更高版本。包管理器版本记录在 `package.json` 的 `packageManager` 字段中。

```bash
git clone https://github.com/siatom/petrel-browser.git
cd petrel-browser
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` 启动 Vite 和 Electron。开发服务器使用 `http://localhost:5173`，启动前需要确保端口空闲。

也可以构建后启动：

```bash
pnpm build
pnpm start
```

### 下载加速

如需使用多连接下载，请将 `aria2c` 加入 `PATH`，或通过环境变量 `PETREL_ARIA2C` 指定可执行文件路径，也可以在“设置 → 下载 → 下载引擎”中填写 aria2c 路径。未配置或不可用时使用 Chromium 下载。应用更新安装包的下载同样优先使用该 aria2c 配置。aria2c 需要单独安装。

### AI 与翻译配置

1. 打开 `petrel://ai`，可添加多个模型提供商。内置 OpenAI、DeepSeek、通义千问（阿里云百炼）、Kimi（Moonshot）、智谱 GLM、硅基流动、Anthropic、Gemini、Ollama 等预设，也可选择自定义接口；每个提供商可维护接口协议（OpenAI 兼容、Anthropic、Gemini、Ollama）、API 地址、API Key 和可用模型列表，并可随时启用、编辑或停用。
2. 使用“测试连接”验证连接参数和模型可用性后保存。
3. 在同一页面的“海燕 Agent”区域选择海燕使用的默认模型和侧边栏停靠位置。
4. 在 `petrel://translation` 的“翻译模型”中从已启用提供商提供的模型里选择一个翻译模型，设置目标语言和译文配色并保存，然后在网页中把鼠标指向文字并单按 `Ctrl` 进行翻译。

翻译文本和海燕读取的页面内容会发送到所选模型对应的接口；未选择模型或所选模型不可用时会在设置页面和结果中给出提示。AI 配置、翻译设置、海燕的历史对话和技能均使用系统加密能力保存在本地。

## 内置页面

内置页面可以直接在地址栏打开，并支持前进、后退。

| 地址 | 页面 |
| --- | --- |
| `petrel://bookmarks` | 书签管理 |
| `petrel://downloads` | 下载管理 |
| `petrel://history` | 历史记录 |
| `petrel://passwords` | 密码管理 |
| `petrel://ai` | AI 配置（模型提供商、海燕 Agent） |
| `petrel://translation` | 翻译设置 |
| `petrel://engines` | 搜索与 AI 引擎 |
| `petrel://settings` | 设置（外观与界面语言、字体、广告过滤、下载、默认浏览器） |
| `petrel://about` | 关于与软件更新 |

## 常用快捷键

以下为 Windows 快捷键；macOS 上将 `Ctrl` 替换为 `Command`，历史记录使用 `Command+Y`（`Command+H` 保留给隐藏应用），后退和前进使用 `Command+[` / `Command+]`，全屏使用 `Control+Command+F`，浏览器菜单使用 `F10`，清除浏览数据使用 `Command+Shift+Delete`（或 `Command+Shift+Backspace`），开发者工具使用 `Option+Command+I`。

| 快捷键 | 操作 |
| --- | --- |
| `Ctrl+T` | 新建标签页 |
| `Ctrl+Shift+N` | 新建无痕标签页 |
| `Ctrl+W` / `Ctrl+F4` | 关闭标签页 |
| `Ctrl+Shift+T` | 恢复关闭的标签页 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 切换到下一个 / 上一个标签页 |
| `Ctrl+1`–`Ctrl+8` / `Ctrl+9` | 切换到第 1–8 个标签页 / 最后一个标签页 |
| `Ctrl+L` / `Alt+D` / `F6` | 聚焦地址栏 |
| `Alt+←` / `Alt+→` | 后退 / 前进 |
| `Ctrl+R` / `F5` | 刷新 |
| `Ctrl+Shift+R` / `Ctrl+F5` | 强制刷新 |
| `Ctrl+F` | 页内查找 |
| `F3` / `Ctrl+G` | 查找下一个（`Shift+F3` 查找上一个） |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | 放大 / 缩小 / 恢复 100% |
| `F8` | 切换海燕助手 |
| `F9` | 切换阅读模式 |
| `Ctrl+D` | 添加或移除当前网页书签 |
| `Ctrl+Shift+O` | 书签管理 |
| `Ctrl+Shift+B` | 切换书签栏显示模式 |
| `Ctrl+J` | 下载管理 |
| `Ctrl+H` | 历史记录 |
| `Ctrl+Shift+P` | 密码管理 |
| `Ctrl+Shift+A` | AI 配置 |
| `Ctrl+Shift+Y` | 翻译设置 |
| `Ctrl+Shift+E` | 搜索与 AI 引擎 |
| `Ctrl+,` | 设置 |
| `Ctrl+Shift+Delete` | 删除浏览数据 |
| `Alt+F` | 浏览器菜单 |
| `F11` | 切换全屏 |
| `F12` / `Ctrl+Shift+I` | 开发者工具 |

## 检查与构建

```bash
pnpm typecheck
pnpm build
```

按当前平台构建安装包：

```bash
pnpm package
```

也可以指定目标平台：

```bash
pnpm package:win
pnpm package:mac
pnpm package:linux
```

输出目录为 `out/`。Windows 产物为 `Petrel-Setup-<版本>-win-x64.exe`，macOS 产物为 `Petrel-<版本>-mac-x64.dmg` 和 `Petrel-<版本>-mac-arm64.dmg`（需在 macOS 上构建），Linux 产物为 `Petrel-<版本>-linux-x86_64.AppImage` 和 `Petrel-<版本>-linux-amd64.deb`（x64 宿主机）。执行 `pnpm install:local` 可安装当前平台刚构建的安装包。

Linux 下密码、AI 配置、翻译设置、海燕对话记录和技能依赖系统密钥环（GNOME Keyring 或 KWallet）；未配置密钥环时这些功能不可用或无法加密保存。macOS 未签名安装包首次打开时需在“系统设置 → 隐私与安全性”中允许运行。

推送和拉取请求到 `main` 分支时，`.github/workflows/ci.yml` 会执行类型检查、界面构建，并打包 Windows、macOS、Linux 安装包作为构建产物。

### 通过 GitHub Actions 发布

`.github/workflows/release.yml` 会在推送 `v*` 标签时，自动在 Windows、macOS、Linux 上构建安装包并发布到 GitHub Release：

```bash
# 先将 package.json 中的 version 更新为对应版本并提交
git tag v1.0.6
git push origin v1.0.6
```

工作流会校验标签名与 `package.json` 版本一致，生成 5 个安装包（Windows、macOS x64/arm64、Linux AppImage/deb）并附带自动生成的变更说明。也可以在 Actions 页面手动触发 `Release` 工作流，仅构建各平台安装包并保存为构建产物，不发布 Release。浏览器内的“关于”页面会读取该工作流发布的最新 Release 检查更新。

## 项目结构

```text
assets/             品牌资源、引擎图标、默认图标与菜单图标
scripts/            开发启动、打包与本地安装脚本
src/main/           主进程、导航、数据存储、海燕 Agent 与后台服务
src/preload/        网页与界面通信桥接
src/renderer/       Vue 界面和样式
src/shared/         共享配置与界面文案（简体中文 / 英文）
```

浏览器会话、书签、历史记录和配置保存在 Electron 的 `userData` 目录中；海燕的历史对话和技能同样保存在该目录下，并优先使用系统加密能力加密。构建产物、依赖和本地工作记录不纳入 Git。

## 许可证

项目采用 [MIT License](LICENSE)。菜单图标使用 Lucide，相关版权及许可声明见 [Lucide 许可证](assets/menu/lucide-LICENSE.txt)。第三方依赖遵循各自的许可证。
