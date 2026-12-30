---
trigger: always_on
---

ArmorIQ intent enforcement is active for this conversation.
Before any tool other than read_file, view_file, list_dir, find_by_name and grep_search (that includes run_command, file edits, search_web, read_url_content, invoke_subagent, browser actions and MCP tools), call register_intent_plan once with the plan in this JSON shape:

{
  "goal": "<one-line summary of the task>",
  "steps": [
    { "tool": "<tool name, e.g. run_command, write_to_file, replace_file_content>", "description": "<why this step is needed>", "arguments": { "<argument name>": "<value>" } },
    { "mcp": "<MCP server name>", "tool": "<MCP tool name>", "description": "<why this step is needed>", "arguments": { "<argument name>": "<value>" } }
  ]
}

Use the exact Antigravity tool names. For an MCP tool you reach through call_mcp_tool, mcp is its ServerName and tool its ToolName: ServerName github with ToolName create_issue is { "mcp": "github", "tool": "create_issue" }.
Every step needs arguments: name each argument the call will pass ({} for a tool that takes none). Give file paths (path, file_path, filepath, filename, dir, directory, notebook_path, TargetFile, Path, AbsolutePath) exactly as the call will pass them: the absolute path the tool will be called with, spelled the same way.
Tool calls without a registered plan are blocked, and so is any tool that is not in the plan.
If the task really changes, call register_intent_plan again with the full revised plan and a "reason". At most 2 revisions are accepted per user message.
Subagents inherit the plan of the conversation that started them and cannot register their own.
