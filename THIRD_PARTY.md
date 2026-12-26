# YY-Research 第三方版权与许可索引

本文件和 [原创部分版权说明](COPYRIGHT.md) 随 Windows 便携包发布。下表的路径相对于解压后的 YY-Research 目录。源码构建会从项目资源和对应版本的依赖中生成这些文件。再分发时请保留所用组件的声明、许可、免责声明和适用的源码获取方式。

| 范围 | 便携包中的文件 |
| --- | --- |
| [Electron](https://github.com/electron/electron) 与 Chromium（仅桌面版） | 包根目录的 `LICENSE`、`LICENSES.chromium.html` 和 `version`。桌面程序使用 YY 的图标及版本信息 |
| PDF.js、CodeMirror、Lezer、Lucide、Feather、KaTeX、Marked、DOMPurify | `app/dist/pdfjs/LICENSE` 和各资源子目录的许可、`app/dist/*-LICENSE*.txt` |
| core-js、Babel、regenerator、sirv、@polka/url 等 | `app/dist/frontend-LICENSES.txt`。包含 PDF.js 与 Note 使用的不同版本 |
| 字体和原始版权声明 | `app/dist/fonts/NOTICE.md` 与同目录许可 |
| NoteDiscovery、obsidian-markdown | `app/runtime/yy-note/LICENSES.md` |
| Note 浏览器依赖及内嵌的 Cytoscape.js、D3 等 | `app/runtime/yy-note/_internal/frontend/vendor/THIRD_PARTY_NOTICES.md`、`app/runtime/yy-note/THIRD_PARTY_BUNDLED.txt` |
| Node.js、静态服务和构建工具 | `app/runtime/LICENSE`、`app/node_modules/` 内各包的许可、`app/LICENSES.md` 和上述前端补充声明 |
| Python、Microsoft 可分发代码、PyInstaller、Expat、libmpdec、setuptools 内置组件 | `app/runtime/licenses/NOTICE.md`、`app/runtime/licenses/Python.txt`、`app/runtime/licenses/note/Python.txt` 和相邻许可目录 |
| certifi（MPL 2.0） | Python 源码与许可在 `app/runtime/licenses/certifi/`。配套证书数据保存在 `app/runtime/yy-read/_internal/certifi/cacert.pem`，可直接读取、复制 |

[项目源码和上游清单](https://github.com/Ever-ww/Yuan_Ye_Research#开源项目与参考来源) · [许可补充材料](https://github.com/Ever-ww/Yuan_Ye_Research/tree/main/resources/licenses)

## 另行获取的内容

Orca、LaTeX 发行版及外部模型需单独获取，使用时请查阅对应条款。Skills 公共目录仅用于发现和定位项目，不授予第三方技能的使用或再分发权。仓库可能为子目录、数据集或图片设置不同条款。下载前请同时核对文件、上游仓库和随附的许可。
