# YY Note

本目录基于 [NoteDiscovery v0.36.5](https://github.com/gamosoft/NoteDiscovery/tree/b54541fe11e31a23f5b39527c96fd122dc607bf5)，与 YY 一起克隆、开发和提交。请从 [YY 根目录](../../../README.md) 启动。忽略规则由 [YY 的 .gitignore](../../../.gitignore) 维护，原作者版权和 [MIT 许可全文](../../../README.md#notediscovery-许可声明) 收录在根 README。

## 本机运行

1. 安装 uv 或 Python 3.10–3.12。双击根目录的 `YY-Research.cmd`，在左侧进入 Note。
2. 使用开发服务器时，先在 YY 根目录运行 `npm.cmd run setup:note`。该命令安装独立依赖，保留本目录中的源码修改。
3. 修改 [Python 接口](backend/main.py) 后，在 YY 的插件管理中重启 Note。修改[编辑器](frontend/app.js)或[页面](frontend/index.html)后，刷新页面即可验证。

Note 默认监听 [127.0.0.1:6772](http://127.0.0.1:6772/)。笔记位于 `%LOCALAPPDATA%\YY-Research\Note`，可以通过 `YY_NOTE_DATA` 指定位置。

### 科研笔记

[YY 科研笔记插件](plugins/research_notes.py)复用 NoteDiscovery 的启动、新建笔记和插件路由。每个库首次启动时生成六个目录和 [AGENTS.md](plugins/research_guide.md)，已有指南优先。隐藏文件 `.yy-research-initialized` 表示已初始化，之后重启不会恢复用户删掉的顶层目录。只对新建空白笔记预填元数据，已有正文和自定义模板保持原样。

YY 内嵌页在进入 Note 时检查 Write 运行状态。仅把在用项目的名称和 ID 传给本地 Note。每个 `思路/<项目名>/` 目录用隐藏的 `.yy-write-<项目ID>` 标记归属，备份或迁移时保留该文件。独立访问 6772 时不请求 Write。首次建库后，如需关闭新笔记预填和项目建目录，可在 Note 自己的插件设置中停用「YY 科研笔记」。

## 上游功能参考

下方介绍来自 NoteDiscovery。YY 的启动入口为 [__main__.py](__main__.py)，服务配置以 YY 的启动代码为准。

<p align="center">
  <img src="docs/logo.svg" alt="NoteDiscovery" width="120">
</p>

<h1 align="center">NoteDiscovery</h1>

<p align="center"><i>Your Self-Hosted Knowledge Base</i></p>

## What is NoteDiscovery?

NoteDiscovery is a **lightweight, self-hosted note-taking application** that puts you in complete control of your knowledge base. Write, organize, and discover your notes with a beautiful, modern interface—all running on your own server.

<p align="center">
  <img src="docs/carousel-1.jpg" alt="Editor and sidebar" width="32%">
  <img src="docs/carousel-2.jpg" alt="Full-text search" width="32%">
  <img src="docs/carousel-6.jpg" alt="Graph view of linked notes" width="32%">
</p>
<p align="center"><sub><i>Write · Find · Discover</i></sub></p>

## 🎯 Who is it for?

- **Privacy-conscious users** who want complete control over their data
- **Developers** who prefer markdown and local file storage
- **Knowledge workers** building a personal wiki or second brain
- **Teams** looking for a self-hosted alternative to commercial apps
- **Anyone** who values simplicity, speed, and ownership

---

<p align="center">
  <a href="https://www.notediscovery.com"><img src="docs/website-button.svg" alt="Official Website"></a>
  &nbsp;&nbsp;
  <a href="https://gamosoft-notediscovery-demo.hf.space"><img src="docs/demo-button.svg" alt="Try Live Demo"></a>
</p>
<p align="center">
  <a href="https://www.pikapods.com/pods?run=notediscovery"><img src="https://www.pikapods.com/static/run-button.svg" alt="Run on PikaPods"></a>
  &nbsp;&nbsp;
  <a href="https://ko-fi.com/gamosoft"><img src="https://ko-fi.com/img/githubbutton_sm.svg" alt="Buy Me a Coffee at ko-fi.com"></a>
</p>

---

## ✨ Why NoteDiscovery?

### vs. Commercial Apps (Notion, Evernote, Obsidian Sync)

| Feature | NoteDiscovery | Commercial Apps |
|---------|---------------|-----------------|
| **Cost** | 100% Free | $xxx/month/year |
| **Privacy** | Your server, your data | Their servers, their terms |
| **Speed** | Lightning fast | Depends on internet |
| **Offline** | Always works | Limited or requires sync |
| **Customization** | Full control | Limited options |
| **No Lock-in** | Plain markdown files | Proprietary formats |

### Key Benefits

- 🔒 **Total Privacy** - Your notes never leave your server
- 📴 **No CDN Required** - The app and its shared links serve every browser library locally, so they work on air-gapped networks — see [documentation/THIRD_PARTY.md](documentation/THIRD_PARTY.md)
- 🔐 **Optional Authentication** - Simple password protection for self-hosted deployments
- 💰 **Zero Cost** - No subscriptions, no hidden fees
- 🚀 **Fast & Lightweight** - Instant search and navigation
- 🎨 **Beautiful Themes** - Multiple themes, easy to customize
- 🔌 **Extensible** - Plugin system for custom features
- 📱 **Responsive** - Works on desktop, tablet, and mobile
- 📂 **Simple Storage** - Plain markdown files in folders
- 🧮 **Math Support** - LaTeX/MathJax for beautiful equations
- 📄 **HTML Export & Print** - Export notes as standalone HTML or print
- 🕸️ **Graph View** - Interactive visualization of connected notes
- ✏️ **Drawing editor** - In-app sketches as `drawing-*.png` next to your notes — see [documentation/DRAWING.md](documentation/DRAWING.md)
- ⭐ **Favorites** - Star your most-used notes for instant access
- 📑 **Outline Panel** - Navigate headings with click-to-jump TOC
- 🤖 **AI Assistant Ready** - MCP integration for Claude, Cursor & more

## 🤖 AI-Powered Note Management

<p align="center">
  <img src="https://img.shields.io/badge/MCP-Compatible-blueviolet?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9IndoaXRlIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0iTTEyIDJhMTAgMTAgMCAxIDAgMTAgMTBIMTJWMnoiLz48cGF0aCBkPSJNMjEuMTggOC44MmMtLjI4LS40LS43Mi0uODItMS4xOC0uODJoLTNjLS40NiAwLS45LjQyLTEuMTguODItLjI4LjQtLjMyLjk4LS4xMiAxLjQybDEuNSAzYy4yLjQ0LjY2LjcgMS4xMi43aDEuMzZjLjQ2IDAgLjkyLS4yNiAxLjEyLS43bDEuNS0zYy4yLS40NC4xNi0xLjAyLS4xMi0xLjQyeiIvPjwvc3ZnPg==" alt="MCP Compatible">
  <img src="https://img.shields.io/badge/Works%20with-Claude-orange?style=for-the-badge" alt="Works with Claude">
  <img src="https://img.shields.io/badge/Works%20with-Cursor-blue?style=for-the-badge" alt="Works with Cursor">
</p>

NoteDiscovery includes a built-in **Model Context Protocol (MCP)** server, letting AI assistants directly interact with your notes:

| What AI Can Do | Example |
|----------------|---------|
| 🔍 **Search & Discover** | *"Find all my notes about literature reviews"* |
| 📝 **Create & Edit** | *"Create a meeting notes template for tomorrow"* |
| 📁 **Organize** | *"Move all project notes to the archive folder"* |
| 🏷️ **Tag & Categorize** | *"List all notes tagged with #urgent"* |
| 📊 **Explore Connections** | *"Show me the knowledge graph of my notes"* |
| ✍️ **Append Ideas** | *"Add this thought to my daily journal"* |

YY disables the HTTP MCP endpoint in `__main__.py`. See [MCP.md](documentation/MCP.md) for the upstream integration and tool descriptions.

## 📺 Watch the tour

<p align="center">
  <a href="https://www.youtube.com/watch?v=qur5uemWeJA">
    <img src="https://img.youtube.com/vi/qur5uemWeJA/maxresdefault.jpg" alt="Watch a short tour" width="720">
  </a>
</p>
<p align="center"><i>▶ Small walkthrough — sharing, favorites, search, backlinks, and more</i></p>

### Dashboard Integration

<a href="https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons@master/svg/notediscovery.svg" target="_blank">
  <img src="https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons@master/svg/notediscovery.svg" alt="NoteDiscovery Icon" width="64" height="64">
</a>

An official icon for NoteDiscovery is now available on [Dashboard Icons](https://dashboardicons.com/icons/notediscovery)!  
Use it in your self-hosted dashboards like Homepage, Homarr, Dashy, Heimdall, etc...

## 📚 Documentation

Want to learn more?

- 🎨 **[THEMES.md](documentation/THEMES.md)** - Theme customization and creating custom themes
- ✨ **[FEATURES.md](documentation/FEATURES.md)** - Complete feature list and keyboard shortcuts
- ✏️ **[DRAWING.md](documentation/DRAWING.md)** - Built-in drawing editor (`drawing-*.png`), save behavior, and API notes
- 🏷️ **[TAGS.md](documentation/TAGS.md)** - Organize notes with tags and combined filtering
- 📋 **[TEMPLATES.md](documentation/TEMPLATES.md)** - Create notes from reusable templates with dynamic placeholders
- 🧮 **[MATHJAX.md](documentation/MATHJAX.md)** - LaTeX/Math notation examples and syntax reference
- 📊 **[MERMAID.md](documentation/MERMAID.md)** - Diagram creation with Mermaid (flowcharts, sequence diagrams, and more)
- 🔌 **[PLUGINS.md](documentation/PLUGINS.md)** - Plugin system and available plugins
- 🧩 **[plugins/contrib/](plugins/contrib/README.md)** - Optional community plugins and how to install them
- 🌐 **[API.md](documentation/API.md)** - REST API documentation and examples
- 🤖 **[MCP.md](documentation/MCP.md)** - AI assistant integration (Claude, Cursor, and more)
- 🔐 **[AUTHENTICATION.md](documentation/AUTHENTICATION.md)** - Enable password protection for your instance
- 🔧 **[ENVIRONMENT_VARIABLES.md](documentation/ENVIRONMENT_VARIABLES.md)** - Configure settings via environment variables
- 📦 **[THIRD_PARTY.md](documentation/THIRD_PARTY.md)** - Locally hosted browser libraries, licences, and how to update them

## 🌍 Multiple Languages

NoteDiscovery supports multiple interface languages via JSON locale files in `locales/`. Open **Settings** → **Language** to choose an installed language.

**To add your own language:** See the [Contributing Guidelines](CONTRIBUTING.md#-contributing-translations) for instructions on creating translation files.

## 🤝 Contributing

**Before submitting a pull request**, especially for major changes, please:
- Read our **[Contributing Guidelines](CONTRIBUTING.md)**
- Open an issue first to discuss major features or significant changes
- Ensure your code follows the project's style and philosophy


## 🔒 Security Considerations

NoteDiscovery is designed for **self-hosted, private use**. Please keep these security considerations in mind:

### Network Security
- ⚠️ **Do NOT expose directly to the internet** without additional security measures
- Run behind a reverse proxy (nginx, Caddy) with HTTPS for production use
- Keep it on your local network or use a VPN for remote access
- YY binds Note to the loopback address `127.0.0.1:6772`.

### Authentication
- **Password protection is DISABLED by default** (default password: `admin`)
- ⚠️ **ENABLE AUTHENTICATION AND CHANGE THE DEFAULT PASSWORD** if exposing to a network!
- See **[AUTHENTICATION.md](documentation/AUTHENTICATION.md)** for complete setup instructions
- To disable auth, set `authentication.enabled: false` in `config.yaml`
- Perfect for single-user or small team deployments
- For multi-user setups, consider a reverse proxy with OAuth/SSO

### Data Privacy
- YY stores notes as plain Markdown files in the configured Note directory.
- No data is sent to external services
- Regular backups are recommended

### Best Practices
- Run on `localhost` or a private network only
- Keep your system and dependencies updated
- Review and audit any plugins you install
- Set appropriate file permissions on the notes directory.

**TL;DR**: Perfect for personal use on your local machine or home network. Enable built-in password protection if needed, or use a reverse proxy with authentication if exposing to wider networks.

## 📄 License

See the [NoteDiscovery copyright and MIT license in the YY README](../../../README.md#notediscovery-许可声明).

---

Made with ❤️ for the self-hosting community
