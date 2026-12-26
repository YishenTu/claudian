<h1 align="center">Claudian</h1>

<p align="center">
  <b>Your favorite coding agents, inside your Obsidian vault.</b>
</p>

<p align="center">
  <a href="https://community.obsidian.md/plugins/realclaudian"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json&amp;query=%24%5B%22realclaudian%22%5D.downloads&amp;label=downloads&amp;style=flat-square&amp;labelColor=27272A&amp;color=7C3AED" alt="Obsidian downloads"></a>
  <a href="https://github.com/YishenTu/claudian"><img src="https://img.shields.io/github/stars/YishenTu/claudian?style=flat-square&amp;label=stars&amp;labelColor=27272A&amp;color=7C3AED" alt="GitHub stars"></a>
  <a href="https://github.com/YishenTu/claudian/releases/latest"><img src="https://img.shields.io/github/v/release/YishenTu/claudian?style=flat-square&amp;label=release&amp;labelColor=27272A&amp;color=7C3AED" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/YishenTu/claudian?style=flat-square&amp;label=license&amp;labelColor=27272A&amp;color=7C3AED" alt="License"></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/21115?utm_source=repository-badge&amp;utm_medium=badge&amp;utm_campaign=badge-repository-21115"><img src="https://trendshift.io/api/badge/repositories/21115" alt="Claudian on Trendshift" width="180"></a>
</p>

<p align="center">
  <a href="#installation">Installation</a> &nbsp;·&nbsp;
  <a href="#features">Features</a> &nbsp;·&nbsp;
  <a href="#documentation">Documentation</a> &nbsp;·&nbsp;
  <a href="https://github.com/YishenTu/claudian/issues">Issues</a>
</p>

<p align="center">
  <img src="assets/Preview.png" alt="Claudian open beside a note in Obsidian, with the chat and the session list" width="100%">
</p>

Claudian embeds AI coding agents in Obsidian and makes your vault their working directory. They can read, write and search your notes, run commands, and carry out multi-step work without leaving the app.

## Supported agents

<p align="center">
  <a href="https://antigravity.google/product/antigravity-cli"><img src="assets/agents/antigravity.svg" alt="" width="32" height="32" align="absmiddle"></a>&nbsp;&nbsp;<a href="https://antigravity.google/product/antigravity-cli">Antigravity&nbsp;CLI</a> &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <a href="https://code.claude.com/docs/en/overview"><img src="assets/agents/claude-code.svg" alt="" width="32" height="32" align="absmiddle"></a>&nbsp;&nbsp;<a href="https://code.claude.com/docs/en/overview">Claude&nbsp;Code</a> &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <a href="https://github.com/openai/codex"><img src="assets/agents/codex.svg" alt="" width="32" height="32" align="absmiddle"></a>&nbsp;&nbsp;<a href="https://github.com/openai/codex">Codex</a> &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="assets/agents/deepseek.svg" alt="" width="32" height="32" align="absmiddle"></a>&nbsp;&nbsp;<a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek&nbsp;Harness</a>
</p>

<p align="center">
  <a href="https://github.com/xai-org/grok-build"><img src="assets/agents/grok.svg" alt="" width="32" height="32" align="absmiddle"></a>&nbsp;&nbsp;<a href="https://github.com/xai-org/grok-build">Grok&nbsp;Build</a> &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <a href="https://github.com/anomalyco/opencode"><img src="assets/agents/opencode.svg" alt="" width="32" height="32" align="absmiddle"></a>&nbsp;&nbsp;<a href="https://github.com/anomalyco/opencode">OpenCode</a> &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <a href="https://github.com/earendil-works/pi"><img src="assets/agents/pi.svg" alt="" width="32" height="32" align="absmiddle"></a>&nbsp;&nbsp;<a href="https://github.com/earendil-works/pi">Pi</a>
</p>

Grok Build 1.x support ends on March 6, 2027; use the [unified release](https://docs.grok.com/build/whats-new).

## Features

- **Commands, skills and mentions**: type `/` or `$` for commands and skills, `@` for files, folders, sessions and profiles.
- **Inline edit**: rewrite a selection or insert at the cursor, with a word-level diff preview.
- **Projects**: group sessions around one goal, with a shared working environment and memory.
- **Scheduled tasks**: have agents work at a set time, once, at an interval or on chosen days, in new or ongoing sessions.
- **Cross-session messaging**: let agents read, message and start other sessions.
- **Profiles**: custom agent setups you can switch between quickly, each with its own model, effort, permission mode and instructions.
- **Side chat**: use `/side` or `/btw`, or select text in the chat, to explore a tangent without touching the main chat.
- **Interactive widgets**: charts, diagrams and calculators you can adjust in chat and in your notes. Each note stores its own copy of the widget, independent of the chat.
- **Plugin API** (experimental): let other Obsidian plugins work with Claudian.

### Layouts

Keep the session list beside the chat, as shown above, or switch to a single pane with tabs. Collapse the sidebar for Zen mode, which leaves a compact composer at the bottom of your note and opens the conversation on demand.

<table>
  <tr>
    <td align="center" valign="top" width="51.2%"><b>Single pane</b><br><br><a href="assets/main-chat-single-pane.png"><img src="assets/main-chat-single-pane.png" alt="Chat with tabs in a single pane"></a></td>
    <td align="center" valign="top" width="48.8%"><b>Zen mode</b><br><br><a href="assets/zen-mode-collapsed.png"><img src="assets/zen-mode-collapsed.png" alt="Compact composer with a one-line activity preview at the bottom of a note"></a></td>
  </tr>
</table>

## Installation

### Requirements

- Obsidian v1.13.0+ on desktop (macOS, Linux or Windows). On Windows, the agents can also [run in WSL](docs/troubleshooting.md#using-a-cli-installed-in-wsl).
- At least one supported agent harness, with a compatible subscription or API provider

### Community plugins

1. In Obsidian, open **Settings → Community plugins → Browse**.
2. Search for **Claudian**, then install and enable it.
3. Open Claudian from the ribbon icon or the command palette.

You can also install it from the [official community plugin page](https://community.obsidian.md/plugins/realclaudian).

<details>
<summary><b>Build from source</b></summary>

<br>

Use the Node.js version in `.node-version` and the Bun version in the `packageManager` field of `package.json`.

```bash
cd /path/to/vault/.obsidian/plugins
git clone https://github.com/YishenTu/claudian.git realclaudian
cd realclaudian
bun ci
bun run build   # or `bun run dev` to rebuild on changes
```

Then enable Claudian in **Settings → Community plugins**.

</details>

## Privacy

- **What is sent**: your input, attached files, images and tool call outputs go to the provider you choose: Anthropic (Claude), OpenAI (Codex), xAI (Grok), Google (Antigravity), or whichever provider you configure in OpenCode, Pi or DeepSeek Harness. Provider settings and environment variables can change the destination.
- **No telemetry**: Claudian's network activity is limited to provider work you start, the MCP endpoints and services you configure, and a `127.0.0.1`-only listener for its session tools in Antigravity, Codex, DeepSeek, Grok and OpenCode sessions.

## Contributing

Bug reports and feature requests are welcome in [GitHub issues](https://github.com/YishenTu/claudian/issues). Read the [contribution guide](CONTRIBUTING.md) before opening a pull request.

## Documentation

- [Profiles](docs/profiles.md)
- [Projects](docs/projects.md)
- [Cross-session messaging](docs/cross-session-messaging.md)
- [Scheduled tasks](docs/scheduled-tasks.md)
- [Plugin API](docs/plugin-api.md)
- [Troubleshooting](docs/troubleshooting.md)

## License

[MIT](LICENSE)
