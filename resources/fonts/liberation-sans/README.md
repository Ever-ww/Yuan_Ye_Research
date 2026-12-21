# Liberation Sans 2.1.5

YY 为 Read 和 Write 的 PDF.js 提供四种 Liberation Sans 字形，供缺少嵌入字体的 PDF 回退使用。字体和许可均保留上游原件。字体内部名称表的版本字段为 `Version 2.1.5`，许可字段为 SIL Open Font License 1.1。版权声明、保留字体名及许可全文见 [LICENSE_LIBERATION](LICENSE_LIBERATION)。

## 来源与验证

- [上游 2.1.5 发布页](https://github.com/liberationfonts/liberation-fonts/releases/tag/2.1.5) 提供 [TrueType 发布包](https://github.com/liberationfonts/liberation-fonts/files/7261482/liberation-fonts-ttf-2.1.5.tar.gz)。本次从 [Void Linux 镜像](https://sources.voidlinux.org/liberation-fonts-ttf-2.1.5/liberation-fonts-ttf-2.1.5.tar.gz) 获取同一份压缩包。
- 压缩包共 2,385,008 字节，SHA-256 为 `7191c669bf38899f73a2094ed00f7b800553364f90e2637010a69c0e268f25d0`，与 [Buildroot 记录](https://lists.buildroot.org/pipermail/buildroot/2021-October/311083.html) 及 [Void Linux 打包清单](https://github.com/void-linux/void-packages/blob/master/srcpkgs/liberation-fonts-ttf/template) 一致。
- 从压缩包的 `liberation-fonts-ttf-2.1.5/` 目录提取下表文件。仅将 `LICENSE` 改名为 `LICENSE_LIBERATION`，保留其原始字节。

| 文件 | SHA-256 |
| --- | --- |
| LiberationSans-Regular.ttf | `76d04c18ea243f426b7de1f3ad208e927008f961dc5945e5aad352d0dfde8ee8` |
| LiberationSans-Bold.ttf | `788abee4c806d660e8aee46689dd8540cd4bb98da03dcc9d171ce3efd99a9173` |
| LiberationSans-Italic.ttf | `e5bae5c4cde31f22142753855f4f8fb86da6ff39955ed3c0a11248b0d16948b0` |
| LiberationSans-BoldItalic.ttf | `698da70fc191cc5f33ad4d6d3fe830fe4624b898ea2e3169955928b7c491f1ee` |
| LICENSE_LIBERATION | `93fed46019c38bbe566b479d22148e2e8a1e85ada614accb0211c37b2c61c19b` |

## 维护

[Vite 配置](../../../vite.config.mjs) 在开发服务和打包时使用相同的标准字体清单。保留 PDF.js 的 Foxit 字体及许可，Liberation Sans 和许可仅从本目录提供。升级后运行 `node --test tests/fonts/pdf-standard.test.mjs`，检查 Chromium 在关闭系统字体回退时能否显示和提取五种字形的样本文字，再核对正式包中的字体和许可。
