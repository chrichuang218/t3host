<h1 align="center"><img src="assets/t3host.png" width="32" align="middle" alt=""> T3Host</h1>

<p align="center">
  <strong>把 Claude · Cage 加进 T3 Code 的模型菜单</strong><br>
  让 Claude 出方案，再切到 Codex 写代码、跑测试，全程用同一条会话。<br>
  Claude Code 在本机的 Cage 虚拟机里运行，你在 T3 Code 里对话和审批。
</p>

<p align="center">
  <a href="#cage"><strong>配置 Cage</strong></a> · <a href="#安装">安装</a> · <a href="#功能">统计</a> · <a href="#隐私与安全">隐私</a> · <a href="#命令">CLI</a> · <a href="README.en.md">English</a>
</p>

<p align="center"><code>Claude · Cage 支持 Windows 和 macOS，实验性</code><br><sub>Skill 统计和会话用量支持 Windows、macOS 和 Linux</sub></p>

> T3Host 是独立社区项目，与 T3 Tools Inc. 和 Anthropic 无关。参见[商标声明](NOTICE)。

https://github.com/user-attachments/assets/778216ff-bb74-4193-ba6e-93d3f7100a19

<p align="center"><sub>演示视频（78 秒，建议开声音）。界面照真实录屏重绘，等待时间已缩短。</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/cage-relay-dark-zh.png">
  <img src="docs/images/cage-relay-zh.png" alt="在同一条 T3 Code 会话中，Claude · Cage 在 Debian 虚拟机里设计方案，用户切到本机 Codex 实现和测试，再按需切到 Antigravity 的 Gemini 复核">
</picture>

<p align="center"><sub>协作示意图。你通过 T3 Code 原生模型选择器手动切换。交接历史时，T3 Code 可能按上下文预算裁剪长对话。</sub></p>

- **在同一个项目里接力。** 把项目文件夹共享给 Cage，Claude Code 就能读写这份代码。切回本机 Codex 后，可以直接检查改动、运行本机测试。
- **Claude Code 留在客机。** T3Host 在启动和运行期间检查账号、共享目录和 Cage 网络出口。检查失败时会断开桥接，不会改用本机的 Claude 或换线路重试。
- **没装 Cage 也能用。** 查看[各模型的 Token 和估算费用](#单会话用量胶囊)，或比较不同引擎的 [Skill 调用排行](#skill-统计)。统计保存在本机，零遥测，不改官方安装文件。

## 安装

需要官方 [T3 Code 桌面端](https://github.com/pingdotgg/t3code) 和 **Node.js 22.13+**。使用 Claude · Cage 还要满足[这些条件](#cage)。只看统计和用量可以跳过 Cage 配置。

> **在 Mac 上使用 Claude · Cage** 请展开下方的「从源码安装」。v1.1.0 发布包中的 Claude · Cage 仅支持 Windows。

先用 `gh auth login` 登录 [GitHub CLI](https://cli.github.com/)，再在空目录里运行以下命令。也可以从 [最新发布页](https://github.com/chrichuang218/t3host/releases/latest) 手动下载，或展开下方的「从源码安装」。

```bash
gh release download -R github.com/chrichuang218/t3host -p t3host.tgz
npm install -g --offline ./t3host.tgz
t3host setup
```

`setup` 会记录安装路径，创建 **T3Host** 启动入口，并询问是否立即打开。以后用它启动 T3 Code，点击左下角「用量」旁的 **T3Host** 即可查看统计。

<details>
<summary>手动下载安装包，不使用 GitHub CLI</summary>

从同一条 [Release](https://github.com/chrichuang218/t3host/releases) 下载 `t3host.tgz` 和 `SHA256SUMS`，在下载目录中校验安装包。

- Windows PowerShell 运行 `(Get-FileHash .\t3host.tgz -Algorithm SHA256).Hash`，与 `SHA256SUMS` 第一列比对，忽略大小写。
- macOS 运行 `shasum -a 256 -c SHA256SUMS`。
- Linux 运行 `sha256sum -c SHA256SUMS`。

校验一致后再安装。

```bash
npm install -g --offline ./t3host.tgz
t3host setup
```

应用内检查和安装更新仍需要 GitHub CLI。也可以手动下载新版，重复上述步骤。

</details>

<details>
<summary>从源码安装（git clone）</summary>

```bash
git clone https://github.com/chrichuang218/t3host
cd t3host
npm ci
npm run build
node bin/cli.mjs setup
```

快捷方式最初从源码目录启动 T3Host。[更新](#更新)后，快捷方式会改用 GitHub 发布的稳定版。要切回源码版，请在源码目录再次运行 `node bin/cli.mjs setup`。

</details>

<details>
<summary>快捷方式、旧入口改名和首次重启</summary>

- Windows 的入口在桌面和开始菜单，macOS 在用户的「应用程序」目录，Linux 在应用菜单。官方图标保持不变。
- 通过官方图标启动的 T3 Code 如果已经打开，T3Host 会询问是否重启一次。它只请求正常退出，超时会请你手动关闭。T3Host 已运行时，再次打开只会把现有窗口切到前台。
- 已有安装可运行 `t3host setup --no-launch`，将「T3 Code (T3Host)」改名为「T3Host」。如果其他程序占用了新名称，安装器会保留原入口并提示你。

</details>

<a name="cage"></a>

## Claude · Cage（Windows 和 macOS，实验性）

[Claude Cage](https://github.com/Lee-xeo/Claude-Cage) 在本机管理 Debian 虚拟机。T3Host 生成一个专用启动器，让你能把虚拟机里的 Claude Code 注册为 T3 Code 的原生提供方。无需在客机里再运行一套 T3 服务。

### 试一次模型接力

例如，要给搜索框加键盘操作，可以在同一条 T3 会话里依次切换模型。

| 在模型选择器里选                     | 可以这样说                                                                               |
| ------------------------------------ | ---------------------------------------------------------------------------------------- |
| **Claude · Cage**                    | 读一下搜索框的实现。设计上下键选择、回车打开、Esc 关闭的交互，先列出边界情况，不改代码。 |
| **Codex**                            | 按刚才的方案实现，在本机跑测试，把没覆盖的情况列出来。                                   |
| **Gemini**（通过 Antigravity，可选） | 对照方案审查改动，重点检查中文输入法选词时回车会不会误触。                               |

T3 Code 负责模型切换、流式回复、审批、停止和历史交接。切到 Claude 时，T3 可能把其他提供方的对话内容一并交给 Claude。原有客机会话不会自动迁入本机会话。想核对各模型的消耗，点开[会话用量胶囊](#单会话用量胶囊)。

### 开始前

- **先安装 [T3Host](#安装) 和 Cage 完整版。** Cage 的安装说明见 [Windows](https://github.com/Lee-xeo/Claude-Cage/blob/main/docs/windows.md) 和 [macOS 14+](https://github.com/Lee-xeo/Claude-Cage/blob/main/docs/getting-started.md)。需要本机 Debian 客机、客机里的 Node.js 22+ 和 T3 默认数据目录。Windows 还需要 .NET Framework 4.x。
- **确认程序安装位置。** T3Host 只在下面的固定位置查找 Cage，找不到时不会显示「Claude · Cage」页。客机数据可另选存储目录。
  - Windows：`%LOCALAPPDATA%\Programs\Cage\resources\cage.exe`。如果安装器建议使用 `D:\Cage`，请在 PowerShell 中运行 `Join-Path $env:LOCALAPPDATA 'Programs\Cage'`，将输出的完整路径填入安装器。
  - macOS：`/Applications/Cage.app` 或 `~/Applications/Cage.app`。
- **准备账号和项目。** 在 Cage 内登录跟随环境网络的受管 Claude 账号，暂不支持账号独立线路。选择「无项目」可直接在客机里工作。要以本机项目为工作目录，先在 Cage 里共享对应的文件夹。

安装 Cage 后重启 T3 Code，从 **T3Host → Claude · Cage** 进入。按下方步骤停用本机 Claude、生成启动器并注册提供方。独立 Web 看板不提供这一页。

> **启用前检查客机设置和共享目录。** 两种模式都能按权限访问 Cage 已挂载的共享目录，修改会直接写回本机原文件。两种模式都读取绑定账号在客机内的 Claude Code 用户设置，包括回复语言、插件和钩子。账号钩子可在客机内运行命令、读写记忆。聊天不加载共享目录中的项目级和本地设置。

### 配置步骤

1. 在 Cage 中启动 Debian 客机，确认账号已登录且联网检查通过。
2. 在 T3「设置 → 智能体提供方」停用本机 Claude 和其他 Claude 实例，清除项目中的 Claude 覆盖与备用模型。保留 Codex 和 Antigravity。
3. 回到 **Claude · Cage** 页刷新，选择账号，点击「生成启动器」和「复制全部」。在 T3「设置 → 智能体提供方」中选择本机与所有项目，添加 Claude 实例。显示名称用 **Claude · Cage**，实例 ID 填 `claude-cage`。**保存前**填入生成的可执行文件路径和配置目录，保持启动参数和环境变量为空，关闭用量访问。
4. 回到本页刷新，点击「检查登录与额度」。它在客机内验证绑定身份并读取订阅限额，不发送聊天消息。通过后，在「无项目」或已共享项目中选择 **Claude · Cage**。两种模式都支持 Claude Code 原生工具，命令在 Linux 客机内执行。「无项目」为每个主会话保留独立的客机工作目录。续聊或委派到同一工作目录时，可以继续使用其中的文件。需要逐次审查操作时选择「需审批」。

<details>
<summary>查看「生成启动器」界面（演示数据）</summary>

![Claude · Cage 的启动器配置步骤，等待选择 Cage 账号（隔离演示环境）](docs/images/cage-setup-zh.png)

</details>

检查通过后，面板会显示「可以使用」。展开「共享项目」可核对 Claude 能访问的文件夹。

![Claude · Cage 配置完成，显示订阅限额、安全检查结果和共享项目（演示数据）](docs/images/cage-ready-zh.png)

<p align="center"><sub>演示数据。图中的额度、检查结果和共享项目均为示例。</sub></p>

<details>
<summary>按需共享 Git 仓库（可选）</summary>

默认不新增共享。更新后请重新生成并注册启动器。以下命令在已构建的 T3Host 源码目录执行。

```powershell
node bin/cli.mjs claude-trust --add "E:\Develop\github"
node bin/cli.mjs claude-trust --test "E:\Develop\github\my-repo"
node bin/cli.mjs claude-trust --remove "E:\Develop\github"
```

macOS 的用法相同，换成本机目录即可，例如 `node bin/cli.mjs claude-trust --add ~/code`。首次自动共享时请使用仓库的真实路径。若项目已经在 Cage 中共享，也可以通过指向它的符号链接打开。

第一条授权该目录下的 Git 仓库在首次聊天或委派时按需共享。只挂载当前仓库或经 Git 双向引用验证的 T3 工作树，不挂载整个根目录。第二条仅预览。第三条撤销后续自动共享，已记住的共享需在 Cage 中手动移除。共享文件可由客机读写，所有使用该客机的会话都可能访问。独立工作树的 Git 管理目录不会自动额外挂载，客机里可以读写其中的文件，但无法运行 Git 命令，请在本机提交。

</details>

<details>
<summary>额度检查、登录排查、图片预览、限制与停用</summary>

### 用量限制与登录检查

配置完成后，直接打开 T3 Code 的 **用量 → 限制** 即可。T3Host 会复用最近 30 秒内的完整读数，否则通过 Cage 的账号刷新接口查询。点击原生「刷新限制」可跳过这段等待。Cage 返回后，T3Host 使用 T3 的原生刷新按钮同步所选环境中的提供方。若仅更新了部分额度或查询失败，面板会短暂提示，旧读数可能仍然可见。关闭面板后不再触发后续刷新。

如需在**手机端或远程 T3 Code**打开用量时也按需刷新 Claude · Cage 额度，可在 **Claude · Cage** 页的「订阅限额」区域手动开启「远程 / 手机端用量按需刷新」（默认关闭，开启需确认）。更新后请重新生成并注册启动器；该功能仅针对 T3 的限额探针在初始化窗口内同步刷新（跳过定时健康检查后 45 秒内的探针，附带 60 秒冷却、每小时 20 次上限及异常自动停用保护）。若刚跑完一次健康检查，45 秒内手机端触发的刷新会被静默跳过。注意：若手机添加了 T3 用量小组件，App 在前台期间小组件每 5 分钟刷新也可能触发该链路。

页面会自动刷新本地状态，只有手动检查才会向客机查询登录与额度。同一账号、启动器和网络配置下，正常续租可保留登录检查结果 24 小时，每次对话启动时仍会在客机内重新核对账号。读取 Cage 状态失败或租约短暂中断时，结果只会暂时隐藏，同一次安全检查恢复后自动重新显示。额度读数超过 30 分钟会变灰并提示重新检查，不会退回「待检查」。重启后仅在实时检查通过时复用脱敏的成功快照。点击「重新检查」可获取最新额度。

### 排查登录问题

「刷新」和命令行 `t3host claude-setup --account 01 --check` 只核对配置与出口，无法证明账号仍在登录。若 T3 同时报「需要处理」和「无法读取限额」，先确认 Cage 内的 Claude Code 登录，再刷新 T3 的智能体提供方与用量限制页。不要启用本机 Claude。终端用户可用 `t3host claude-setup --account 01` 生成启动器，账号编号按实际选择。源码版将 `t3host` 换成 `node bin/cli.mjs`。

### 使用限制

跨提供方的历史由 T3 按上下文预算交接，长历史可能裁剪。本机的 MCP 服务和仅存于本机的附件路径不可用。共享文件的修改会写回本机，独立工作树也需要在 Cage 中获得授权。账号、共享路径或出口检查失效会结束本次桥接。恢复后刷新提供方并手动重试。

### 客机图片预览

共享项目内的图片由 T3 直接打开本机原文件。对于没有映射的客机图片（如 `/home/用户/截图.png` 和 `/tmp/截图.png`），Claude 在本轮用 `Read` 读取绝对路径后，T3 可在工具记录和回复中显示预览，无需额外共享目录。无项目会话也支持。回复中的 Markdown 插图使用本轮读取的图片。如果 Claude 只给出了图片链接或单独的路径，T3Host 会在正文末尾补上预览。

T3Host 在 `~/.t3host/claude-native/image-cache/` 保存工具返回的 PNG、JPEG、GIF 或 WebP（单张最多 10 MiB）。缓存跨会话和重启保留，超过 2 GiB 时优先清理最早写入的图片。清理后对应的历史预览会失效。若工具未返回图片数据，或希望保留原图，请将图片保存到共享项目。升级前的历史记录不会自动补图。

### 升级与停用

升级后如果提示重新配置，请在「Claude · Cage」页重新生成启动器，并在原 `claude-cage` 实例中更新两条路径。在 macOS 上移除了生成启动器时使用的 Node.js 后，也需要重新生成，用 Homebrew 升级 Node.js 不受影响。要停用，先切换到其他提供方，再在 T3 设置中禁用或移除 `claude-cage`。仅关闭 T3Host 不会停用提供方。详见[隔离范围](SECURITY.md#7-native-claude-cage-provider)。

</details>

## 功能

以下功能在 Windows、macOS 和 Linux 上均可使用，无需安装 Cage。

### Skill 统计

汇总 Codex、Claude Code、OpenCode、Antigravity 等引擎的调用。可以按时间、来源、引擎和触发方式筛选，区分你手动点名的 `$skill` 或 `/skill` 与模型自动读取的 Skill。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/skill-stats-dark-zh.png">
  <img src="docs/images/skill-stats-zh.png" alt="T3Host 的 30 天 Skill 统计，展示四个引擎的每日调用曲线、手动与自动触发次数及排行">
</picture>

<p align="center"><sub>演示数据。界面跟随 T3 Code 切换明暗主题和中英文。</sub></p>

按 `/` 搜索 Skill 名或线程标题，点排行中的 Skill 查看详情和最近调用。可以复制 `$skill-name` 粘贴到对话里再次调用，按 `Esc` 返回。

- **看趋势。** 每种颜色代表一个引擎。悬停查看某天的调用明细，或按 `Tab` 聚焦图表后用左右方向键切换日期。还支持 Grok、Grok Build、Pi、Muse Code 等引擎。
- **查「吃灰」。** 列表显示当前筛选范围内没有调用记录的已安装 Skill。个人、插件和内置 Skill 分组显示。点文件夹图标可以定位目录，T3Host 不会替你删除文件。
- **导出数据。** 可以导出 CSV 或 JSON 到 `~/.t3host/exports`，也可以在终端运行 `t3host skills --range 30d`。更多查询见 [Skill 使用指南](SKILL.md)。

![吃灰 Skill 按个人、插件和内置来源分组，右侧可复制调用名或打开目录（演示数据）](docs/images/unused-skills-zh.png)

### 单会话用量胶囊

模型选择器左侧依次显示上下文占比、最近可测轮次的估算输出速度（`tok/s`）、会话估算费用和最近一轮缓存命中率（`CH`）。空间不足时从右往左收起。首轮只有上下文快照时，就只显示上下文。

<p align="center">
  <img src="docs/images/capsule-zh.png" width="490" alt="会话用量浮窗显示 Claude Code 到 Codex 的交接、Token 拆分和各模型费用，下方为输入框内的用量胶囊"><br>
  <sub>演示数据和示例单价。胶囊显示最近一轮的缓存命中率，浮窗同时显示整条会话的命中率。</sub>
</p>

点击胶囊查看 Token 拆分、引擎交接和各模型用量。悬停或用 `Tab` 聚焦输出速度，可以查看具体计算依据。在「设置」里关闭「显示用量胶囊」即可隐藏它。

<details>
<summary>费用、输出速度和刷新频率怎么算</summary>

- **速度口径**为已完成的主代理轮次的输出 Token（含思考）除以扣除可识别等待后的耗时。工具、审批和用户输入的等待时间重叠时只扣一次，与正文或思考并行的工具按后台任务处理。首字延迟仍计入，和纯生成 TPS 有差异。会话平均使用可测轮次的总输出除以相应总时长。计时缺失或有效时长不足 1 秒时跳过该轮。
- **费用**：按 T3 Code 自己缓存的价格表（与它的「用量」页一致）和你在 T3 Code 里设置的单价估算。表里没有的模型（如 `glm-5.4`）标为「未定价」。可以在浮窗或「设置」里给它设置单价（只存本机 `~/.t3host`），保存后立即重算，未定价的用量不会被算成免费。
- **刷新频率**。只读查询 `statev2.sqlite`。有轮次在运行时每 3 秒刷新，窗口在前台时每 15 秒刷新，后台不刷新；切换会话或发送消息时立即刷新。

</details>

### 设置与诊断

可以直接[检查更新](#更新)、补充模型单价，或点击「复制诊断报告」获取脱敏报告。正常时诊断只显示一行结论，异常时会列出问题项。「详细信息」里有各项检查结果、运行信息和最近一次启动各阶段的耗时。

<details>
<summary>查看设置页（演示数据）</summary>

![设置页包含 GitHub 更新入口、用量胶囊开关、示例模型单价和折叠的诊断项](docs/images/about-zh.png)

</details>

## 隐私与安全

- **统计留在本机。** T3Host 不发送遥测，只读打开 `statev2.sqlite`。统计归档、导出、日志和自定义单价保存在 `~/.t3host`。删除 T3 Code 会话不会自动删除已归档的统计。
- **联网范围。** 统计和用量查询在本机完成。手动检查或安装更新会访问 GitHub Releases。选用 Claude · Cage 时，Claude Code 通过客机网络访问模型服务。
- **页面隔离。** T3Host 运行在 CDP 私有隔离环境中，界面使用封闭的 Shadow DOM。重建归档等操作需要真实用户点击确认。
- **本机看板。** `t3host web` 只监听 `127.0.0.1`，校验 Host、Origin 和每次启动生成的随机令牌。

> **本机调试端口没有身份验证。** T3Host 启动的 T3 Code 仅在 `127.0.0.1` 上开放随机调试端口，但本机其他进程也能通过它控制窗口。请在可信机器上使用。`t3host stop` 只卸下增强界面，完全退出 T3 Code 才会关闭该端口。详见 [安全说明](SECURITY.md)。

## 命令

| 命令                                   | 作用                                                                              |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| `t3host setup [--app 路径]`            | 安装快捷方式「T3Host」                                                            |
| `t3host` / `t3host launch`             | 用 T3Host 打开 T3 Code（已运行则切到前台）                                        |
| `t3host status [--json]`               | 查看 T3Host 是否已挂载                                                            |
| `t3host stop`                          | 卸下 T3Host，T3 Code 继续运行                                                     |
| `t3host attach [--port N] [--replace]` | 连接一个已开启调试端口的 T3 Code；`--replace` 热替换正在运行的 T3Host             |
| `t3host doctor [--json] [--report]`    | 诊断问题；`--report` 生成脱敏的问题报告                                           |
| `t3host skills [选项]`                 | 在终端查看 Skill 统计（`--range 30d`、`--provider claude`、`--json`、`--csv` 等） |
| `t3host web [--port N] [--no-open]`    | 在浏览器里打开统计与诊断看板，不含 Cage（仅 `127.0.0.1`）                         |
| `t3host claude-setup [选项]`           | 准备或检查 Claude · Cage 原生提供方                                               |
| `t3host claude-trust [选项]`           | 管理可按需共享其中 Git 仓库的可信目录                                             |
| `t3host update [--check]`              | 手动检查或安装 GitHub Releases 最新稳定版                                         |

完整选项见 `t3host --help`。

## 更新

T3Host 不会自动检查更新。打开 **设置 → 检查更新**，即可查看 [GitHub Releases](https://github.com/chrichuang218/t3host/releases) 上的最新稳定版。版本号高于本地时，点「更新」并确认。进度和结果显示在同一栏，详细日志保存在 `~/.t3host/update.log`。

检查和安装都通过有仓库读取权限的 GitHub CLI 进行。T3Host 只接受 `vX.Y.Z` 格式的稳定版标签。安装前会校验 `t3host.tgz` 的 SHA-256，再离线安装。尚未发版或无法读取仓库时，设置页会说明原因。

- **npm 全局安装**会更新原来的全局包。
- **源码安装和私有副本**会将新版装到 `~/.t3host/app/<版本>`，快捷方式随之切换。更新过程保留源码目录和本地改动。

运行中的 T3Host 会自动切换到新版，T3 Code 无需重启。只有无法在设置页直接安装时，才会显示手动安装命令。

也可以在终端操作。如果没有全局 `t3host` 命令，可用 `node "$HOME/.t3host/bin/launch.mjs"` 代替它。

```bash
t3host update --check   # 只检查版本
t3host update           # 安装新版
```

## 工作原理

T3Host 通过 Chromium 调试协议（CDP）挂载界面，不改动官方的 `app.asar`，保留 T3 Code 的代码签名和自动更新机制。

1. **启动**：`launch` 用官方原版 T3 Code 可执行文件启动，只额外加上 `--remote-debugging-address=127.0.0.1 --remote-debugging-port=<随机端口>`。
2. **挂载**。桥接进程只连接 T3 Code 的应用窗口，在私有隔离环境中注册通信通道，并注入轻量入口脚本。
3. **按需加载**：首次悬停、聚焦或点击 T3Host 按钮或用量胶囊时加载完整界面。Skill 统计在后台线程读取数据，打开用量胶囊不会触发统计扫描。
4. **单实例**：同一时间只运行一个 T3Host，状态记录在 `~/.t3host/runtime.json`。启动日志在 `~/.t3host/launch.log`，最近几次启动的各阶段结果在 `~/.t3host/startup.json`。

## 卸载

如果启用了 Claude · Cage，请先在 T3 设置中停用或移除该提供方。

1. 运行 `t3host stop`（或直接关闭 T3 Code）。
2. 删除快捷方式「T3Host」：
   - Windows：桌面和开始菜单。
   - macOS：`~/Applications`。
   - Linux：`~/.local/share/applications/t3code-t3host.desktop`。
3. 删除数据目录 `~/.t3host`。这会同时删除 Skill 统计归档和导出文件。
4. 如果是全局安装，再运行 `npm rm -g t3host`。

官方安装文件保持不变。

## 遇到问题

运行 `t3host doctor`，或在「设置」页的诊断区点击「复制诊断报告」。报告会去掉用户名和家目录路径。检查内容后贴到 [Issues](https://github.com/chrichuang218/t3host/issues)。

## 参与开发

见 [CONTRIBUTING.md](CONTRIBUTING.md)。

```bash
npm ci
npm run check        # lint + 类型检查 + 单元测试 + 真浏览器 E2E
npm run playground   # 不需要 T3 Code，用模拟界面调试 UI
```

如果 T3Host 对你有帮助，欢迎点个 ⭐ Star。你会把哪些任务交给不同的模型？欢迎在 [Issues](https://github.com/chrichuang218/t3host/issues) 分享你的工作流。

社区友链 · [LINUX DO](https://linux.do/)

## 许可

[MIT](LICENSE)。界面中部分组件与引擎图标改编自 T3 Code（MIT），第三方声明见 [NOTICE](NOTICE)。
