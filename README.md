# agy-jetbrain-mcp

An Antigravity (`agy`) plugin that connects to a running JetBrains IDE's built-in MCP server on macOS only when a JetBrains IDE is open.
When no JetBrains IDE is running (or none has an active built-in MCP server), the plugin enters quiet standby and exposes zero tools so Antigravity starts cleanly without MCP error banners or wasted context tokens.

## How it works

1. At MCP startup, `scripts/proxy.mjs` queries macOS AppKit (`NSWorkspace.sharedWorkspace.runningApplications`) for active GUI JetBrains IDEs (`activationPolicy === 0`), excluding JetBrains Toolbox, Gateway, Fleet, and background `stdioMcpServer` helper processes.
2. If no JetBrains IDE is running, the proxy completes the MCP handshake directly and returns an empty tool list (`tools: []`).
3. If a JetBrains IDE is running, the proxy resolves its MCP port (from an optional config file, `IJ_MCP_SERVER_PORT`, or automatic macOS `lsof` inspection of the running IDE PID in `64342..64542`) and transparently forwards stdio JSON-RPC messages to `<RunningIDE>/Contents/MacOS/<binary> stdioMcpServer`.
4. The check runs once at MCP startup with zero background polling. After opening a JetBrains IDE mid-session, run `/mcp` in `agy` and select **Restart** on the JetBrains server.

## Supported macOS JetBrains IDEs (release and EAP)

IntelliJ IDEA (Ultimate and Community), PhpStorm, WebStorm, PyCharm (Professional and Community), GoLand, Rider, CLion, RubyMine, DataGrip, DataSpell, RustRover, Aqua, MPS, and Android Studio.

## Requirements

- macOS with Node.js 22 or newer.
- A JetBrains IDE (2025.2+) with **Settings > Tools > MCP Server > Enable MCP Server** checked when IDE tools are needed.
- Antigravity CLI (`agy`) or Antigravity App.

## Installation

Install directly from GitHub:

```bash
agy plugin install https://github.com/zaherg/agy-jetbrain-mcp
```

Or validate and install from a local checkout:

```bash
agy plugin validate --strict .
agy plugin install .
```

## Optional configuration

No configuration file is needed when the JetBrains IDE listens on the default MCP range (`64342..64542`).
To override ports, pick a preferred IDE when multiple IDEs are open, or supply an explicit command from JetBrains' **Copy Stdio Config**, create `~/.gemini/config/jetbrains-mcp.json` (or `${PLUGIN_DATA}/config.json`, or set `JETBRAINS_MCP_CONFIG`):

```json
{
  "preferredBundleId": "com.jetbrains.PhpStorm",
  "ports": {
    "com.jetbrains.PhpStorm": 64442,
    "com.jetbrains.intellij": 64342
  }
}
```

Supported keys:

- `preferredBundleId` (string): Prefer this bundle ID when multiple JetBrains IDEs are running.
- `port` (integer `1..65535`): Default MCP port override for any running JetBrains IDE.
- `ports` (object): Per-IDE port map keyed by bundle ID (for example `com.jetbrains.PhpStorm`) or product name (for example `phpstorm`).
- `command` (string): Custom stdio bridge executable override.
- `args` (string array): Arguments passed to `command` (defaults to `["stdioMcpServer"]`).
- `env` (object of strings): Extra environment variables merged into the bridge process.

## Verification

Run the automated test suite and plugin validator from the repository root:

```bash
npm test
npm run validate
```

## License

MIT
