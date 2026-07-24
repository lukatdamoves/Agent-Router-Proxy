# Agent Router Proxy

Open-source local proxy so **Kilo Code** (and similar tools) can use
[AgentRouter](https://agentrouter.org) with multiple models.

## Files

| File | Purpose |
| --- | --- |
| `Agent Router Proxy.bat` | Double-click to open the GUI (no console) |
| `Agent Router Proxy.vbs` | Same, fully silent (prefer this if bat still flashes) |
| `app.ps1` | GUI: API key field + Start / Stop (auto-saves key) |
| `proxy.mjs` | Proxy server (Node.js, no npm deps) |
| `config.txt` | Auto-saved API key + base URL (created by the app) |
| `README.md` | This file |

## Requirements

- Windows
- [Node.js](https://nodejs.org) 18+

## Use

1. Double-click **`Agent Router Proxy.bat`**
2. Paste your AgentRouter API key (saved automatically)
3. Click **Start**
4. In Kilo Code, add a custom provider:

| Field | Value |
| --- | --- |
| Provider API | OpenAI Compatible |
| Base URL | `http://127.0.0.1:18989/v1` |
| API key | `local-proxy` |
| Model | any ID from the list below |

5. Click **Stop** when finished

### System tray (hidden icons)

Check **Minimize to system tray (hidden icons)** in the GUI (on by default, auto-saved).

- **X** or **minimize** hides the window into the tray (near the clock / `^`)
- **Left-click / double-click** tray icon = show window again
- **Right-click** tray icon = Show / Start / Stop / Exit

Uncheck the option if you want X to fully quit.

## Models

| Model ID | Upstream API |
| --- | --- |
| `claude-opus-4-8` | Anthropic `/v1/messages` |
| `claude-opus-4-7` | Anthropic `/v1/messages` |
| `claude-opus-4-6` | Anthropic `/v1/messages` |
| `kimi-k3` | OpenAI `/v1/chat/completions` |
| `gpt-5.6-sol` | OpenAI `/v1/chat/completions` |
| `gpt-5.5` | OpenAI `/v1/chat/completions` |
| `glm-5.2` | OpenAI `/v1/chat/completions` |

The proxy auto-routes by model name (Claude family → Anthropic; others → OpenAI)
and converts formats when Kilo’s provider type does not match.

## Thinking & images — who controls what?

**Short answer:** mostly **the model + AgentRouter + Kilo**, not a special “enable”
switch inside this proxy.

| Feature | How it works |
| --- | --- |
| **Thinking / reasoning** | If Kilo sends thinking/reasoning fields and the **model + AgentRouter** support them, the proxy **forwards** them (Claude path also sends Anthropic beta headers that include thinking). Kilo model/provider settings decide whether thinking is requested. |
| **Images / vision** | Same idea: if Kilo attaches images and the **model supports vision** on AgentRouter, it works on the **native** path (OpenAI client → OpenAI models, or Anthropic client → Claude). |
| **Cross-format conversion** | If you use one OpenAI Compatible provider for **Claude**, the proxy converts text well, but **images are simplified** (placeholders) and **thinking streams may not map 1:1**. Prefer **Anthropic Messages** provider for Claude if you need vision + thinking reliably. |

So:

1. **Model must support it** on AgentRouter (e.g. vision-capable Claude/GPT).
2. **Kilo** must enable / send the feature (image attachments, thinking/effort options if exposed).
3. **Proxy** does not invent capabilities; it routes and (when needed) converts.

### Recommended Kilo setup for best features

| Models | Provider API in Kilo |
| --- | --- |
| `claude-opus-4-8` / `4-7` / `4-6` | **Anthropic Messages** (best for thinking + images) |
| `kimi-k3`, `gpt-5.5`, `gpt-5.6-sol`, `glm-5.2` | **OpenAI Compatible** |

You can still use a single OpenAI Compatible provider for all models (convenient);
text chat works; advanced vision/thinking on Claude is better with Anthropic Messages.

## License

MIT — free to use, modify, and share.
