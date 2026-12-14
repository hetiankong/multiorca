# MultiOrca

[English](README.md) · [构建与升级](CONTRIBUTING.md) · [功能验证清单](docs/compatibility.md)

在一个 Mac 窗口里切换 [Orca](https://github.com/stablyai/orca) 和 [Multica](https://github.com/multica-ai/multica)。分屏时可以左边写代码、右边看工单。切换页面会保留终端进程、页面和输入中的内容。

![左侧为 Orca 测试终端，右侧为 Multica 登录页面](docs/split.svg)

上图按隐藏测试窗口的实际布局展示三个 Chromium 视图。终端使用临时测试环境，邮箱栏为空。

## 从源码构建

目前面向 **Apple Silicon Mac**。需要 Xcode 命令行工具、Git、Node.js 22.16 或更高版本和 npm。首次构建会在项目内下载 Node、pnpm、Bun、Rust、两个官方源码包及 Multica CLI。上游依赖也会使用包管理器的缓存。

```sh
git clone https://github.com/hetiankong/multiorca.git
cd multiorca
npm run setup
npm run package
```

解压 `dist/` 下的 ZIP，把 **MultiOrca.app** 拖入“应用程序”。本地构建使用临时签名，尚未通过 Apple Developer ID 签名和公证。

## 开始使用

1. 完成 Orca 的初始设置，在新配置里打开项目。原版工作区和登录状态不会自动导入。
2. 点击顶部 **Multica**。如果已有 `~/.multica/desktop.json`，默认读取其中的服务地址。没有这份配置时连接官方云服务。首次需要单独登录。
3. 点击 **分屏**，拖动右侧滑块调整宽度，双击恢复各占一半。窗口较窄时会收起 Orca 侧栏。
4. 右上角的设置可以单独指定 API、Web 和 WebSocket 地址。保存后重启。点击“恢复桌面版配置”只会清除 MultiOrca 的地址覆盖。

| 快捷键 | 操作 |
| --- | --- |
| ⌃⌘1 | 切换到 Orca |
| ⌃⌘2 | 切换到 Multica |
| ⌃⌘3 | 左右分屏 |
| ⌃⌘← / ⌃⌘→ | 切换到上一个或下一个视图 |

### 把 Multica 工作区固定到顶部

从 MultiOrca 0.2.0 起，在 **Multica Desktop** 模式登录后，点顶部 **Multica 右侧的下拉箭头**。点工作区右侧的图钉即可固定，再点一次取消。可以连续固定多个工作区，标签按固定顺序排列。

![顶部的三个示例工作区标签](docs/workspace-tabs.png)

点标签直接回到该工作区上次打开的页面。分屏时只切换右侧的 Multica，窗口较窄时点 **+N** 查看更多工作区。也可以在下拉列表里直接点工作区名称，按 Esc 关闭列表。

固定记录保存在这台 Mac 上，按 Multica 服务和账号分开。退出后标签会隐藏，同一账号重新登录后恢复。Web 模式使用网站自己的工作区菜单。

**Multica Desktop 模式**内置官方桌面界面、命令行程序和语音组件，提供工单弹窗、文件选择、未读提醒和可选的菜单栏入口。**Web 模式**使用独立浏览器会话，不加载桌面桥接或本地运行时。此模式需要可访问的 Multica 网页地址。

如果原版客户端已经在本机接任务，可以保持新运行时停止。MultiOrca 的 Multica 运行时默认关闭自动启动。需要它接任务时，登录后点击“本地运行时”，确认工作区和设备后再启动。启用后，Agent 可访问当前用户能使用的文件和开发工具。

也可以通过 `multiorca://orca`、`multiorca://multica` 或 `multiorca://split` 打开对应视图。桌面模式支持直接进入指定页面，例如 `multiorca://split/issues` 打开分屏和工单列表。可选页面为 `issues`、`inbox`、`agents`、`projects`、`runtimes`。

## 接入自部署的 Multica

点右上角的滑块图标，打开 **MultiOrca 设置 → Multica 连接**，客户端选 **Multica Desktop**。如果网页和 API 共用一个反向代理，按下表示例填写，域名换成自己的。

| 字段 | 示例 |
| --- | --- |
| API | `https://tasks.example.org` |
| Web | `https://tasks.example.org` |
| WebSocket | `wss://tasks.example.org/ws` |

API 填服务根地址，不要再加 `/api`。如果前后端分域，Web 填登录网站，API 和 WebSocket 填后端对应地址。保存后按 **⌘Q** 完全退出，重新打开并登录。用另一端更新工单，确认当前页面能自动刷新。反向代理需要支持 `/ws` 的 WebSocket 升级。公网请用 HTTPS 和 WSS，本机回环隧道可用 HTTP 和 WS。

独立设置保存在 `~/Library/Application Support/MultiOrca/Multica/server.json`。点“恢复桌面版配置”后会重新读取 `~/.multica/desktop.json`，若该文件不存在则使用官方云服务。只有可用网页时可选 **Multica Web**，它使用独立的浏览器登录状态。切换服务不会搬迁服务端数据。

## 版本与许可

两个官方版本分别锁定在 [versions.json](versions.json)。点击设置里的“检查上游版本”可按需查询 GitHub，不会自动下载安装。安装并登录 GitHub CLI 后也可运行 `npm run upstream` 对比正式发布版。更新经过构建和测试后再安装，官方客户端的自动更新器不会覆盖 MultiOrca。

MultiOrca 是独立社区项目。原创集成代码使用 [MIT](LICENSE)，上游组件保留[各自许可](third_party/)。Multica 的界面标识、托管、商业嵌入及 EE 组件另有条款。项目不运营托管服务，与两个官方项目均无隶属关系。
