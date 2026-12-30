# Petrel

<div align="center">

<img src="assets/branding/petrel-icon.png" alt="Petrel" width="96">

</div>

基于 Electron、Vue 3 和 TypeScript 的桌面浏览器，使用 Chromium 渲染网页，提供标签页、书签管理、下载管理、历史记录、密码管理和 AI 翻译功能。支持 Windows x64、macOS（x64 / arm64）和 Linux x64 安装包构建配置。

## 功能

- 标签页：新建、复制、固定、静音、恢复关闭的标签页，以及前进、后退、缩放和页内查找。
- 地址栏：输入网址或搜索内容，提供书签、历史记录和内置页面建议。
- 广告过滤：基于 EasyList 与 EasyList China 规则拦截广告请求并隐藏广告元素，定期更新本地规则缓存；网页存在拦截记录时在地址栏右侧显示盾牌图标，点击可查看该网页的拦截数量和请求列表；可在设置中关闭广告过滤、选择内置规则、添加自定义规则列表并手动更新规则。
- 阅读模式：点击地址栏右侧的阅读按钮或按 `F9` 提取网页正文，隐藏广告和页面杂物，支持选择微软雅黑（默认）、宋体、黑体、楷体、仿宋等字体，调整字号、切换标准/更宽/更紧三档行距、切换配色和切换标准/宽版阅读宽度，按 `Esc` 或再次点击按钮退出。
- 书签：文件夹管理、拖放排序、批量移动和删除、HTML 导入导出，以及书签栏显示设置。
- 网站图标：同步缺失的 favicon，并将图标保存到本地书签。
- 链接检查：检查所有目录中的书签，按正常、失效、待确认展示结果；确认后可一键清除失效链接。HTTP 404 和 410 归为失效，超时、访问受限和其他错误归为待确认。
- 下载：显示进度、速度和连接数；支持通过 aria2c 下载，失败时回退到 Chromium 下载。可在设置的“下载”分类中设置默认下载目录、是否每次下载前询问保存位置，以及 aria2c 可执行文件路径；下载面板右上角可直接跳转到该设置分类。
- 历史记录：搜索、打开、删除记录，以及清空历史。
- 密码：保存、查看和删除登录凭据，使用 Electron `safeStorage` 加密存储。
- AI 翻译：配置模型提供商、API 地址、API Key 和模型，支持 OpenAI 兼容接口、Anthropic、Gemini 和 Ollama 协议，以及目标语言和译文配色设置。
- 外观：浅色、深色和跟随系统主题。
- 默认浏览器：在 Windows 设置中将 Petrel 注册为默认浏览器候选，并打开系统“默认应用”设置；从系统链接启动时在当前窗口打开网页。macOS 和 Linux 暂不支持在应用内设置默认浏览器。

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

如需使用多连接下载，请将 `aria2c` 加入 `PATH`，或通过环境变量 `PETREL_ARIA2C` 指定可执行文件路径，也可以在“设置 → 下载 → 下载引擎”中填写 aria2c 路径。未配置或不可用时使用 Chromium 下载。aria2c 需要单独安装。

### AI 与翻译配置

1. 打开 `petrel://ai`，可添加多个模型提供商，并为每个提供商维护接口协议、API 地址、API Key 和可用模型列表；提供商可随时启用、编辑或停用。
2. 使用“测试连接”验证连接参数和模型可用性后保存。
3. 在 `petrel://translation` 的“翻译模型”中从已启用提供商提供的模型里选择一个翻译模型，设置目标语言和译文配色并保存，然后在网页中使用翻译功能。

翻译文本会发送到所选翻译模型对应的接口；未选择翻译模型或所选模型不可用时会在翻译设置和翻译结果中给出提示。AI 配置使用系统加密能力保存在本地。

## 内置页面

内置页面可以直接在地址栏打开，并支持前进、后退。

| 地址 | 页面 |
| --- | --- |
| `petrel://bookmarks` | 书签管理 |
| `petrel://downloads` | 下载管理 |
| `petrel://history` | 历史记录 |
| `petrel://passwords` | 密码管理 |
| `petrel://ai` | AI 配置 |
| `petrel://translation` | 翻译设置 |
| `petrel://settings` | 设置（外观、字体、广告过滤、下载、默认浏览器） |

## 常用快捷键

以下为 Windows 快捷键；macOS 上将 `Ctrl` 替换为 `Command`，历史记录使用 `Command+Y`（`Command+H` 保留给隐藏应用），后退和前进使用 `Command+[` / `Command+]`，全屏使用 `Control+Command+F`，浏览器菜单使用 `F10`，清除浏览数据使用 `Command+Shift+Delete`（或 `Command+Shift+Backspace`）。

| 快捷键 | 操作 |
| --- | --- |
| `Ctrl+T` | 新建标签页 |
| `Ctrl+W` | 关闭标签页 |
| `Ctrl+Shift+T` | 恢复关闭的标签页 |
| `Ctrl+L` | 聚焦地址栏 |
| `Alt+←` / `Alt+→` | 后退 / 前进 |
| `Ctrl+R` / `F5` | 刷新 |
| `Ctrl+F` | 页内查找 |
| `F9` | 切换阅读模式 |
| `Ctrl+D` | 添加或移除当前网页书签 |
| `Ctrl+Shift+O` | 书签管理 |
| `Ctrl+Shift+B` | 切换书签栏显示模式 |
| `Ctrl+J` | 下载管理 |
| `Ctrl+H` | 历史记录 |
| `Ctrl+Shift+P` | 密码管理 |
| `Ctrl+Shift+A` | AI 配置 |
| `Ctrl+Shift+Y` | 翻译设置 |
| `Ctrl+,` | 设置 |
| `F11` | 切换全屏 |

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

Linux 下密码、AI 配置和翻译设置依赖系统密钥环（GNOME Keyring 或 KWallet）；未配置密钥环时这些功能不可用。macOS 未签名安装包首次打开时需在“系统设置 → 隐私与安全性”中允许运行。

### 通过 GitHub Actions 发布

`.github/workflows/release.yml` 会在推送 `v*` 标签时，自动在 Windows、macOS、Linux 上构建安装包并发布到 GitHub Release：

```bash
# 先将 package.json 中的 version 更新为对应版本并提交
git tag v1.0.4
git push origin v1.0.4
```

工作流会校验标签名与 `package.json` 版本一致，生成 5 个安装包（Windows、macOS x64/arm64、Linux AppImage/deb）并附带自动生成的变更说明。也可以在 Actions 页面手动触发 `Release` 工作流，仅构建各平台安装包并保存为构建产物，不发布 Release。

## 项目结构

```text
assets/             品牌资源、默认图标与菜单图标
scripts/            开发启动脚本
src/main/           主进程、导航、数据存储和后台服务
src/preload/        网页与界面通信桥接
src/renderer/       Vue 界面和样式
src/shared/         共享配置
```

浏览器会话、书签、历史记录和配置保存在 Electron 的 `userData` 目录中。构建产物、依赖和本地工作记录不纳入 Git。

## 许可证

项目采用 [MIT License](LICENSE)。菜单图标使用 Lucide，相关版权及许可声明见 [Lucide 许可证](assets/menu/lucide-LICENSE.txt)。第三方依赖遵循各自的许可证。
