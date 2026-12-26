# YY-Research 桌面版

## Windows 使用

- 源码双击 [YY-Research-Desktop.cmd](../YY-Research-Desktop.cmd)，也可从项目根目录运行 `npm.cmd run desktop`。首次启动自动准备开发环境，从 Electron 官方发行渠道下载锁定版本的运行时并核对校验值。浏览器入口 `YY-Research.cmd` 无需下载 Electron 运行时。
- 将 [Windows x64 便携包](https://github.com/Ever-ww/Yuan_Ye_Research/releases/latest/download/YY-Research-Windows-x64.zip) 完整解压后双击 `YY-Research.exe`，保留同目录的文件。包内已带 Electron、Node.js 和 Python 服务，Orca 与 LaTeX 按需独立安装。只想使用系统浏览器时可双击 `YY-Research-Web.exe`。
- 点 × 将窗口收起到系统托盘，后台任务可继续。点击托盘图标或再次双击程序恢复原窗口。按 Alt 显示菜单，F5 或 Ctrl+R 刷新，F11 全屏。按 Ctrl+Q 或右键托盘图标选择「退出 YY」。请先保存工作并等待任务完成。
- 默认使用 [127.0.0.1:5173](http://127.0.0.1:5173/)。已运行的 YY 会被复用，桌面退出时原服务继续运行。如果先启动的网页后台停止了，按 F5 重新连接。端口被其他程序占用时，先核对占用程序，再点「重试」。

## 数据、配对与清理

桌面和网页共用 Read、Write、Note、Skills 的本机数据。窗口中的浏览器资料存放在 `%LOCALAPPDATA%\YY-Research\Desktop`。它与 Edge 等浏览器相互独立。首次打开 Agent 请在桌面窗口内点击「连接本机 Orca」。桌面端不会从其他浏览器复制凭据。

1. 退出前保存工作。便携包可在「设置 → 存储与卸载」中打开向导，或退出后双击包内的 `Uninstall.exe`。向导会核对本副本的文件清单，默认保留科研资料、独立软件和桌面浏览数据。
2. 要清除桌面浏览数据，先在 Orca 中撤销对应设备，再退出所有 YY 桌面窗口，备份后手动移除上面的 `Desktop` 子目录。下次启动需重新连接。不要删除整个 YY 数据目录。
3. 源码版清理向导保留开发环境。若仅移除桌面运行时，退出桌面端，确认是当前项目生成的文件后，移除项目内的 `.cache/electron`、`node_modules/electron/dist` 和 `node_modules/electron/path.txt`。运行 `npm.cmd run setup:desktop` 可重新下载。独立安装的 Orca、TinyTeX 请按[卸载说明](../backend/README.md#存储与卸载)处理。

## 开发与验收

[main.cjs](main.cjs) 管理窗口、单实例、菜单和托盘。[workspace.cjs](workspace.cjs) 使用所选 Node.js 运行 [工作台启动器](../scripts/launch-yy.mjs)。启动器先尝试监听本机端口，端口占用时核实 YY 健康接口。仅实际监听成功的子进程拥有服务。关闭命令只在父子进程的私有通道传递，网页不接收系统权限或关机接口。窗口沿用原 Agent 与 Note 内嵌页面，限制顶层导航，剪贴板读取和 Orca 麦克风访问需要用户确认。

| 从项目根目录执行 | 用途 |
| --- | --- |
| `npm.cmd run setup:desktop` | 已安装锁定的开发依赖时，仅准备 Electron |
| `npm.cmd run build` 后运行 `npm.cmd run test:desktop` | 源码构建、启动器、窗口、外链及服务归属测试 |
| `npm.cmd run package:windows` | 在 Windows x64 生成 `release/YY-Research/`、`YY-Research-Windows-x64.zip` 和校验文件。重新打包前请退出旧副本，旧目录会带时间戳保留 |
| `npm.cmd run test:desktop:package` | 解压验证、清理后再次解压、实际窗口启动和内置服务测试 |

桌面 EXE 未签名。可在 ZIP 所在目录运行 `Get-FileHash .\YY-Research-Windows-x64.zip`，与 `SHA256SUMS.txt` 对照。Electron 许可及 Chromium 声明见包根目录，详细信息见[第三方索引](../THIRD_PARTY.md)。
