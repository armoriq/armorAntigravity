---
description: Manage the local ArmorIQ policy (list, add, remove, default, template). Only the user can apply a change.
---

ArmorIQ policy workflow.

1. Run this with run_command, where ARGS is everything the user wrote after /armor, or `list` if they wrote nothing:
   `~/.gemini/config/armoriq/armorantigravity policy ARGS`
   If ArmorIQ asks for an intent plan first, register one with a run_command step for it.
2. Show the user the command's full output, unchanged.
3. Commands: list, view, add allow|deny|hold <tool>[, <tool>], remove <id>, reset, default allow|deny|hold, template all-allow|lockdown|strict-read-only|balanced, cancel [id], help. Rules use Antigravity tool names such as run_command, write_to_file, replace_file_content, view_file, search_web or mcp_<server>_<tool>, or a program that run_command runs, such as git or rm. Unknown names are refused.
4. A change is only staged. Never run `policy confirm`, never edit files under ~/.armoriq, and never look for another way to apply it. Tell the user to run the confirm command from the output in their own terminal and approve the change in the dialog it opens. That dialog is what protects the policy: the user should cancel any dialog they did not start. ArmorIQ also tries to block an agent from running confirm, as a best effort.
