# YY-Research 桌面版

## Windows 使用

- 将 [Windows x64 便携包](https://github.com/Ever-ww/Yuan_Ye_Research/releases/latest/download/YY-Research-Windows-x64.zip) 完整解压后双击 `YY-Research.exe`，保留同目录的文件。包内已带 Electron、Node.js 和 Python 服务，Orca 与 LaTeX 按需独立安装。只想使用系统浏览器时可双击 `YY-Research-Web.exe`。
- 源码双击 [YY-Research-Desktop.cmd](../YY-Research-Desktop.cmd)，也可从项目根目录运行 `npm.cmd run desktop`。首次启动自动准备开发环境，从 Electron 官方发行渠道下载锁定版本的运行时并核对校验值。浏览器入口 `YY-Research.cmd` 无需下载 Electron 运行时。
- 桌面端和网页版共用 [127.0.0.1:5173](http://127.0.0.1:5173/) 上的工作台，先开哪一端都可以。如果先开网页版，请保留启动窗口。关闭或刷新网页不会停止服务。桌面窗口按 Alt 显示菜单，F5 或 Ctrl+R 刷新，F11 全屏。
- 升级前请保存工作并从旧版退出 YY。若旧版由网页版启动，请在原启动窗口按 Ctrl+C 停止后台，再启动新版。端口被其他程序占用时，先核对占用程序，再点「重试」。

## 关闭窗口

点 × 默认会询问。即使先开网页版，再从桌面端连接，也使用同一组关闭选项。

| 操作 | 结果 |
| --- | --- |
| 退出并停止后台 | 停止当前工作台及其管理的全部后台，连接它的网页会断开。独立运行的 Orca 会保留 |
| 收起到托盘 | 任务和网页继续运行。点击托盘图标或再次双击程序可恢复窗口 |
| 取消 | 保持桌面窗口打开 |

勾选「记住我的选择」后，关闭偏好对两种启动顺序都生效。右键托盘图标或按 Alt 打开「工作台」菜单，在「关闭窗口时」中可切回「每次询问」。即使选择了自动退出，检测到插件忙碌、有实时连接或无法确认状态时，停止后台前仍会询问。请提前保存工作，独立运行的任务可能无法检测。

按 Ctrl+Q 或右键托盘图标选择「退出 YY」可直接请求退出，不受收起偏好影响。停止后台前会请你确认。

## 数据、配对与清理

桌面和网页共用 Read、Write、Note、Skills 的本机数据。窗口中的浏览器资料存放在 `%LOCALAPPDATA%\YY-Research\Desktop`。它与 Edge 等浏览器相互独立。首次打开 Agent 请在桌面窗口内点击「连接本机 Orca」。桌面端不会从其他浏览器复制凭据。

1. 退出前保存工作。便携包可在「设置 → 存储与卸载」中打开向导，或退出后双击包内的 `Uninstall.exe`。向导会核对本副本的文件清单，默认保留科研资料、独立软件和桌面浏览数据。
2. 要清除桌面浏览数据，先在 Orca 中撤销对应设备，再退出所有 YY 桌面窗口，备份后手动移除上面的 `Desktop` 子目录。下次启动需重新连接。不要删除整个 YY 数据目录。
3. 源码版清理向导保留开发环境。若仅移除桌面运行时，退出桌面端，确认是当前项目生成的文件后，移除项目内的 `.cache/electron`、`node_modules/electron/dist` 和 `node_modules/electron/path.txt`。运行 `npm.cmd run setup:desktop` 可重新下载。独立安装的 Orca、TinyTeX 请按[卸载说明](../backend/README.md#存储与卸载)处理。

## 开发与验收

[main.cjs](main.cjs) 管理窗口、单实例、菜单和托盘。[workspace.cjs](workspace.cjs) 使用所选 Node.js 运行[工作台启动器](../scripts/launch-yy.mjs)。桌面端通过本机同一用户的私有 IPC 核对工作台实例并请求退出。端口和健康接口仅用于识别服务，网页无法通过 HTTP 关闭工作台。窗口沿用原 Agent 与 Note 内嵌页面，限制顶层导航，剪贴板读取和 Orca 麦克风访问需要用户确认。

| 从项目根目录执行 | 用途 |
| --- | --- |
| `npm.cmd run setup:desktop` | 已安装锁定的开发依赖时，仅准备 Electron |
| `npm.cmd run build` 后运行 `npm.cmd run test:desktop` | 源码构建、启动器、窗口、外链及服务归属测试 |
| `npm.cmd run package:windows` | 在 Windows x64 生成 `release/YY-Research/`、`YY-Research-Windows-x64.zip` 和校验文件。重新打包前请退出旧副本，旧目录会带时间戳保留 |
| `npm.cmd run test:desktop:package` | 解压验证、清理后再次解压、实际窗口启动和内置服务测试 |

桌面 EXE 未签名。可在 ZIP 所在目录运行 `Get-FileHash .\YY-Research-Windows-x64.zip`，与 `SHA256SUMS.txt` 对照。Electron 许可及 Chromium 声明见包根目录，详细信息见[第三方索引](../THIRD_PARTY.md)。
