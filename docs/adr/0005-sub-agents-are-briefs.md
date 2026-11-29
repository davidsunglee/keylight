# Sub-agents are briefs, not registered agents

A skill dispatches a general-purpose sub-agent and tells it to read a brief by path. Nothing is registered with Claude Code or Codex, so the same brief works in both harnesses and ships inside the plugin with the skills that use it. Registered agent definitions would give each harness's native agent features, but would have to be written and installed once per harness.
