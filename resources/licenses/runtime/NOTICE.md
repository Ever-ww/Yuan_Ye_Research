# YY-Research 的 Windows Python 运行环境

`yy-read` 为 Read、Write 和 Skills 提供服务，`yy-note` 为 Note 提供服务。请在再分发时一并保留许可文件与版权声明。

- [Python.txt](Python.txt) 和 [note/Python.txt](note/Python.txt) 分别随两个解释器提供，包含 Microsoft 分发条款。仅面向 Windows 10 和 Windows 11。系统提供 Universal CRT 及 API Set 组件。随 Python 提供的 Visual C++ 运行库保持原样，不用于其他平台。
- [Expat](https://github.com/libexpat/libexpat/blob/R_2_4_7/expat/COPYING) 由 pyexpat 使用，见 [EXPAT-COPYING.txt](EXPAT-COPYING.txt)。[libmpdec](https://github.com/python/cpython/blob/v3.10.4/Modules/_decimal/libmpdec/mpdecimal.c) 由 decimal 使用，见 [LIBMPDEC-LICENSE.txt](LIBMPDEC-LICENSE.txt)。两个服务均适用。
- [packages](packages/) 和 [note/packages](note/packages/) 保留各自构建环境中的依赖声明。两个服务共用的构建工具 setuptools 所包含的第三方组件许可见 [setuptools-vendor](setuptools-vendor/)。这些目录也包含构建环境中仅用于打包的组件许可，实际运行时以各服务包含的代码为准。[PyInstaller 打包例外](https://pyinstaller.org/en/stable/license.html)。
- [certifi](https://github.com/certifi/python-certifi) 的 Python 源码随包提供在 [certifi/](certifi/) 中。对应的未修改证书数据为 [cacert.pem](../yy-read/_internal/certifi/cacert.pem)。这些源文件采用 [Mozilla Public License 2.0](certifi/MPL-2.0.txt)，可直接复制使用。另可查阅 [上游发行版本](https://pypi.org/project/certifi/#history)。

## certifi

This Source Code Form is subject to the terms of the Mozilla Public License,
v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain
one at https://mozilla.org/MPL/2.0/.
