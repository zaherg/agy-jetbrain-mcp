import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const QUERY_TIMEOUT_MS = 2000;
const QUERY_MAX_BUFFER = 1024 * 1024;

// JetBrains built-in MCP server defaults to 64342 and increments on conflicts (e.g. 64343, 64442).
// Keep 63342..63352 out of this range because that is the IDE's built-in static file web server.
export const MCP_PORT_MIN = 64342;
export const MCP_PORT_MAX = 64542;
const PREFERRED_MCP_PORTS = [64342, 64442];

// Base macOS bundle identifiers (lowercase) for IntelliJ-platform IDEs with built-in MCP support.
// Excludes non-IDE JetBrains apps such as Toolbox, Gateway, and Fleet.
const JETBRAINS_IDE_BUNDLE_BASES = new Set([
	"com.jetbrains.intellij",
	"com.jetbrains.intellij.ce",
	"com.jetbrains.phpstorm",
	"com.jetbrains.webstorm",
	"com.jetbrains.pycharm",
	"com.jetbrains.pycharm.ce",
	"com.jetbrains.pycharm.community",
	"com.jetbrains.goland",
	"com.jetbrains.rider",
	"com.jetbrains.clion",
	"com.jetbrains.rubymine",
	"com.jetbrains.datagrip",
	"com.jetbrains.dataspell",
	"com.jetbrains.rustrover",
	"com.jetbrains.aqua",
	"com.jetbrains.mps",
	"com.google.android.studio",
]);

const MAC_RUNNING_APPS_SCRIPT = `
ObjC.import("AppKit");
const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
const out = [];
for (let i = 0; i < Number(apps.count); i++) {
	const app = apps.objectAtIndex(i);
	if (app.terminated || Number(app.activationPolicy) !== 0) continue;
	const bundleId = app.bundleIdentifier ? ObjC.unwrap(app.bundleIdentifier) : "";
	if (!bundleId) continue;
	out.push({
		bundleId,
		name: app.localizedName ? ObjC.unwrap(app.localizedName) : "",
		pid: Number(app.processIdentifier),
		executablePath: app.executableURL ? ObjC.unwrap(app.executableURL.path) : "",
		bundlePath: app.bundleURL ? ObjC.unwrap(app.bundleURL.path) : "",
		active: Boolean(app.active),
	});
}
JSON.stringify(out);
`;

const ALLOWED_CONFIG_KEYS = new Set([
	"preferredBundleId",
	"port",
	"ports",
	"command",
	"args",
	"env",
]);

function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidPort(value) {
	return Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function normalizeBundleId(bundleId) {
	return bundleId.trim().toLowerCase().replace(/(?:-eap|\.eap)$/, "");
}

export function isJetBrainsIdeBundleId(bundleId) {
	if (typeof bundleId !== "string" || bundleId.trim().length === 0) {
		return false;
	}
	return JETBRAINS_IDE_BUNDLE_BASES.has(normalizeBundleId(bundleId));
}

export function parsePortNumber(value) {
	if (typeof value === "number") {
		return isValidPort(value) ? value : null;
	}
	if (typeof value === "string" && /^\d{1,5}$/.test(value.trim())) {
		const parsed = Number.parseInt(value.trim(), 10);
		return isValidPort(parsed) ? parsed : null;
	}
	return null;
}

export function validateConfig(raw, configPath) {
	if (!isRecord(raw)) {
		throw new Error(`Invalid JetBrains MCP config in ${configPath}: expected a JSON object`);
	}

	for (const key of Object.keys(raw)) {
		if (!ALLOWED_CONFIG_KEYS.has(key)) {
			throw new Error(`Invalid JetBrains MCP config in ${configPath}: unknown key "${key}"`);
		}
	}

	const config = {};

	if (raw.preferredBundleId !== undefined) {
		if (typeof raw.preferredBundleId !== "string" || raw.preferredBundleId.trim().length === 0) {
			throw new Error(`Invalid JetBrains MCP config in ${configPath}: preferredBundleId must be a non-empty string`);
		}
		config.preferredBundleId = raw.preferredBundleId.trim();
	}

	if (raw.port !== undefined) {
		const port = parsePortNumber(raw.port);
		if (port === null) {
			throw new Error(`Invalid JetBrains MCP config in ${configPath}: port must be an integer between 1 and 65535`);
		}
		config.port = port;
	}

	if (raw.ports !== undefined) {
		if (!isRecord(raw.ports)) {
			throw new Error(`Invalid JetBrains MCP config in ${configPath}: ports must be an object mapping IDE names or bundle IDs to port numbers`);
		}
		const ports = {};
		for (const [key, value] of Object.entries(raw.ports)) {
			if (key.trim().length === 0) {
				throw new Error(`Invalid JetBrains MCP config in ${configPath}: ports keys must be non-empty`);
			}
			const port = parsePortNumber(value);
			if (port === null) {
				throw new Error(`Invalid JetBrains MCP config in ${configPath}: ports["${key}"] must be an integer between 1 and 65535`);
			}
			ports[key.trim().toLowerCase()] = port;
		}
		config.ports = ports;
	}

	if (raw.command !== undefined) {
		if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
			throw new Error(`Invalid JetBrains MCP config in ${configPath}: command must be a non-empty string`);
		}
		config.command = raw.command.trim();
	}

	if (raw.args !== undefined) {
		if (!Array.isArray(raw.args) || !raw.args.every((item) => typeof item === "string")) {
			throw new Error(`Invalid JetBrains MCP config in ${configPath}: args must be an array of strings`);
		}
		config.args = [...raw.args];
	}

	if (raw.env !== undefined) {
		if (!isRecord(raw.env) || !Object.values(raw.env).every((item) => typeof item === "string")) {
			throw new Error(`Invalid JetBrains MCP config in ${configPath}: env must be an object of string values`);
		}
		config.env = { ...raw.env };
	}

	return config;
}

export function resolveConfigPath(env = process.env, home = homedir(), fileExists = existsSync) {
	if (typeof env.JETBRAINS_MCP_CONFIG === "string" && env.JETBRAINS_MCP_CONFIG.trim().length > 0) {
		return env.JETBRAINS_MCP_CONFIG.trim();
	}

	const dataDir = (env.JETBRAINS_MCP_DATA_DIR || env.PLUGIN_DATA || "").trim();
	const candidates = [];
	if (dataDir.length > 0) {
		candidates.push(join(dataDir, "config.json"));
	}
	candidates.push(join(home, ".gemini", "config", "jetbrains-mcp.json"));

	for (const candidate of candidates) {
		if (fileExists(candidate)) {
			return candidate;
		}
	}
	return null;
}

export function loadOptionalConfig(
	env = process.env,
	home = homedir(),
	fsDeps = { existsSync, readFileSync },
) {
	const explicitPath = typeof env.JETBRAINS_MCP_CONFIG === "string" && env.JETBRAINS_MCP_CONFIG.trim().length > 0
		? env.JETBRAINS_MCP_CONFIG.trim()
		: null;
	const configPath = resolveConfigPath(env, home, fsDeps.existsSync);
	if (!configPath) {
		return { config: null, configPath: null };
	}

	if (explicitPath && !fsDeps.existsSync(configPath)) {
		throw new Error(`JetBrains MCP config file not found at JETBRAINS_MCP_CONFIG: ${configPath}`);
	}

	let parsed;
	try {
		parsed = JSON.parse(fsDeps.readFileSync(configPath, "utf8"));
	} catch (error) {
		throw new Error(`Failed to parse JetBrains MCP config at ${configPath}: ${error.message}`, { cause: error });
	}

	return {
		config: validateConfig(parsed, configPath),
		configPath,
	};
}

export function parseLsofListeningPorts(stdout) {
	const ports = new Set();
	for (const rawLine of stdout.split(/\r?\n/)) {
		if (!rawLine.startsWith("n")) continue;
		const addr = rawLine.slice(1).trim();
		const match = /^(?:127\.0\.0\.1|localhost|\[::1\]|\*):(\d{1,5})$/i.exec(addr);
		if (!match) continue;
		const port = Number.parseInt(match[1], 10);
		if (isValidPort(port)) {
			ports.add(port);
		}
	}
	return [...ports].sort((a, b) => a - b);
}

export function pickJetBrainsMcpPort(listeningPorts) {
	const candidates = listeningPorts
		.filter((port) => port >= MCP_PORT_MIN && port <= MCP_PORT_MAX)
		.sort((a, b) => a - b);
	if (candidates.length === 0) {
		return null;
	}
	for (const preferred of PREFERRED_MCP_PORTS) {
		if (candidates.includes(preferred)) {
			return preferred;
		}
	}
	return candidates[0];
}

export function lookupConfiguredPort(ide, config, env = process.env) {
	if (config?.ports) {
		const keys = [
			ide.bundleId.toLowerCase(),
			normalizeBundleId(ide.bundleId),
			ide.name.trim().toLowerCase(),
		].filter(Boolean);
		for (const key of keys) {
			if (config.ports[key] !== undefined) {
				return config.ports[key];
			}
		}
	}

	if (config?.port !== undefined) {
		return config.port;
	}

	if (config?.env?.IJ_MCP_SERVER_PORT !== undefined) {
		const envPort = parsePortNumber(config.env.IJ_MCP_SERVER_PORT);
		if (envPort !== null) {
			return envPort;
		}
	}

	if (env.IJ_MCP_SERVER_PORT !== undefined) {
		const envPort = parsePortNumber(env.IJ_MCP_SERVER_PORT);
		if (envPort !== null) {
			return envPort;
		}
	}

	return null;
}

export function prioritizeRunningIdes(ides, preferredBundleId) {
	const preferredLower = preferredBundleId ? preferredBundleId.trim().toLowerCase() : null;
	const preferredBase = preferredBundleId ? normalizeBundleId(preferredBundleId) : null;

	return [...ides].sort((a, b) => {
		const score = (ide) => {
			const lower = ide.bundleId.toLowerCase();
			if (preferredLower && lower === preferredLower) return 3;
			if (preferredBase && normalizeBundleId(ide.bundleId) === preferredBase) return 2;
			if (ide.active) return 1;
			return 0;
		};
		return score(b) - score(a);
	});
}

async function defaultRunCommand(file, args) {
	return execFileAsync(file, args, {
		timeout: QUERY_TIMEOUT_MS,
		maxBuffer: QUERY_MAX_BUFFER,
		encoding: "utf8",
	});
}

export async function detectRunningJetBrainsIdes({
	platform = process.platform,
	runCommand = defaultRunCommand,
} = {}) {
	if (platform !== "darwin") {
		return [];
	}

	const { stdout } = await runCommand("/usr/bin/osascript", [
		"-l",
		"JavaScript",
		"-e",
		MAC_RUNNING_APPS_SCRIPT,
	]);

	const parsed = JSON.parse(stdout.trim() || "[]");
	if (!Array.isArray(parsed)) {
		throw new Error("Unexpected running applications output from osascript");
	}

	return parsed.filter((app) => (
		isRecord(app) &&
		typeof app.bundleId === "string" &&
		isJetBrainsIdeBundleId(app.bundleId) &&
		Number.isInteger(app.pid) &&
		app.pid > 0 &&
		typeof app.executablePath === "string" &&
		app.executablePath.length > 0
	));
}

export async function discoverListeningPortsForPid(pid, runCommand = defaultRunCommand) {
	if (!Number.isInteger(pid) || pid <= 0) {
		return [];
	}
	try {
		const { stdout } = await runCommand("/usr/sbin/lsof", [
			"-w",
			"-nP",
			"-a",
			"-p",
			String(pid),
			"-iTCP",
			"-sTCP:LISTEN",
			"-F",
			"n",
		]);
		return parseLsofListeningPorts(stdout);
	} catch (error) {
		// macOS lsof exits with status 1 when the target process has no matching listening sockets.
		if (error && error.code === 1) {
			return parseLsofListeningPorts(typeof error.stdout === "string" ? error.stdout : "");
		}
		throw error;
	}
}

export async function resolveJetBrainsTarget({
	platform = process.platform,
	env = process.env,
	home = homedir(),
	runCommand = defaultRunCommand,
	fsDeps = { existsSync, readFileSync },
	logger = console.error,
} = {}) {
	const { config } = loadOptionalConfig(env, home, fsDeps);

	let runningIdes;
	try {
		runningIdes = await detectRunningJetBrainsIdes({ platform, runCommand });
	} catch (error) {
		logger(`[jetbrains-mcp] Failed to inspect running JetBrains IDEs: ${error.message}`);
		return null;
	}

	if (runningIdes.length === 0) {
		return null;
	}

	const ordered = prioritizeRunningIdes(runningIdes, config?.preferredBundleId);

	for (const ide of ordered) {
		const configuredPort = lookupConfiguredPort(ide, config, env);
		let port = configuredPort;

		if (port === null) {
			try {
				const listeningPorts = await discoverListeningPortsForPid(ide.pid, runCommand);
				port = pickJetBrainsMcpPort(listeningPorts);
			} catch (error) {
				logger(`[jetbrains-mcp] Failed to inspect MCP port for ${ide.name} (pid ${ide.pid}): ${error.message}`);
				continue;
			}
		}

		// Skip a running IDE when no MCP port is configured and none is listening in the MCP port range.
		if (port === null) {
			continue;
		}

		const command = config?.command ?? ide.executablePath;
		const args = config?.args ?? ["stdioMcpServer"];
		const mergedEnv = {
			...env,
			...(config?.env ?? {}),
			IJ_MCP_SERVER_PORT: String(port),
		};

		return {
			ide,
			port,
			command,
			args,
			env: mergedEnv,
		};
	}

	return null;
}
