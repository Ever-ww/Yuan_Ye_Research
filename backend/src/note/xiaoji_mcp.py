"""Bot-local stdio entry point for the bundled NoteDiscovery MCP server."""

import sys
import urllib.request
from pathlib import Path

# Orca launches from the Bot's directory with Python in isolated mode.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from mcp_server.config import MCPConfig
from mcp_server.server import MCPServer


# Edits continue to use Orca's existing file tools, approvals and review UI.
READ_TOOLS = frozenset({
    "health_check", "list_folders", "list_notes", "get_note", "search_notes",
    "get_backlinks", "get_graph", "list_tags", "get_notes_by_tag", "get_recent_notes",
})


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def tool_error(message):
    return {"isError": True, "content": [{"type": "text", "text": message}]}


class XiaojiMCP(MCPServer):
    def handle_list_tools(self, params):
        tools = super().handle_list_tools(params)["tools"]
        return {"tools": [{**tool, "annotations": {"readOnlyHint": True, "openWorldHint": False}}
                          for tool in tools if tool["name"] in READ_TOOLS]}

    def handle_call_tool(self, params):
        name = params.get("name")
        if not isinstance(name, str) or name not in READ_TOOLS:
            return tool_error("小记的 Note MCP 仅提供笔记检索与阅读工具。")
        args = params.get("arguments", {})
        if not isinstance(args, dict):
            return tool_error("请检查工具参数。")
        for key in ("path", "folder", "parent"):
            value = args.get(key)
            if value is not None and (not isinstance(value, str) or "\\" in value or ":" in value
                                      or any(part.startswith(".") for part in value.split("/"))):
                return tool_error("请使用笔记库内的相对路径。")
        # The Bot can outlive Note. Don't send searches to a different app
        # that happens to occupy this port after Note stops.
        health = self.client.health_check()
        if (not health.success or not isinstance(health.data, dict)
                or health.data.get("app") != "NoteDiscovery" or health.data.get("status") != "healthy"):
            return tool_error("无法连接本机 Note，请在 YY 插件管理中检查服务。")
        if name == "health_check":
            return {"content": [{"type": "text", "text": "NoteDiscovery OK"}]}
        result = super().handle_call_tool(params)
        if result["content"][0]["text"].startswith(("Failed to ", "Search failed:", "Error:")):
            result["isError"] = True
        return result


if __name__ == "__main__":
    port = int(sys.argv[1])
    if not 1 <= port <= 65535:
        raise SystemExit("Invalid Note port")
    # Never inherit a proxy, API key or remote server URL from the harness.
    urllib.request.install_opener(urllib.request.build_opener(
        urllib.request.ProxyHandler({}), NoRedirect()))
    XiaojiMCP(MCPConfig(base_url=f"http://127.0.0.1:{port}", api_key=None,
                        timeout=8, max_retries=1)).run()
