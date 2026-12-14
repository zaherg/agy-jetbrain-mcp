#!/usr/bin/env node

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveJetBrainsTarget } from "./detect.mjs";

const SERVER_NAME = "jetbrains-mcp-standby";
const SERVER_VERSION = "0.1.0";
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const STANDBY_CALL_MESSAGE =
	"No running JetBrains IDE with an active built-in MCP server was detected when this session started. " +
	"Open a JetBrains IDE with MCP Server enabled, then restart this MCP server (/mcp).";

function writeJsonRpc(output, payload) {
	output.write(`${JSON.stringify(payload)}\n`);
}

export function createStandbyResponder(output, info = {}) {
	const serverName = info.name ?? SERVER_NAME;
	const serverVersion = info.version ?? SERVER_VERSION;

	return function handleLine(line) {
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			writeJsonRpc(output, {
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: "Parse error" },
			});
			return;
		}

		if (!message || typeof message !== "object" || Array.isArray(message)) {
			writeJsonRpc(output, {
				jsonrpc: "2.0",
				id: null,
				error: { code: -32600, message: "Invalid Request" },
			});
			return;
		}

		// JSON-RPC notifications omit "id" and must not receive a response.
		if (!Object.prototype.hasOwnProperty.call(message, "id")) {
			return;
		}

		const { id, method, params } = message;

		switch (method) {
			case "initialize": {
				const protocolVersion =
					params && typeof params.protocolVersion === "string" && params.protocolVersion.trim().length > 0
						? params.protocolVersion
						: DEFAULT_PROTOCOL_VERSION;
				writeJsonRpc(output, {
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion,
						capabilities: {
							tools: {},
						},
						serverInfo: {
							name: serverName,
							version: serverVersion,
						},
					},
				});
				return;
			}
			case "ping":
				writeJsonRpc(output, { jsonrpc: "2.0", id, result: {} });
				return;
			case "tools/list":
				writeJsonRpc(output, { jsonrpc: "2.0", id, result: { tools: [] } });
				return;
			case "resources/list":
				writeJsonRpc(output, { jsonrpc: "2.0", id, result: { resources: [] } });
				return;
			case "prompts/list":
				writeJsonRpc(output, { jsonrpc: "2.0", id, result: { prompts: [] } });
				return;
			case "tools/call":
				writeJsonRpc(output, {
					jsonrpc: "2.0",
					id,
					result: {
						isError: true,
						content: [{ type: "text", text: STANDBY_CALL_MESSAGE }],
					},
				});
				return;
			default:
				writeJsonRpc(output, {
					jsonrpc: "2.0",
					id,
					error: { code: -32601, message: `Method not found: ${String(method)}` },
				});
		}
	};
}

function attachLineReader(stream, onLine, onEnd) {
	let buffer = "";
	stream.setEncoding("utf8");
	stream.on("data", (chunk) => {
		buffer += chunk;
		while (true) {
			const newlineIndex = buffer.indexOf("\n");
			if (newlineIndex === -1) break;
			const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
			buffer = buffer.slice(newlineIndex + 1);
			if (line.length > 0) {
				onLine(line);
			}
		}
	});
	stream.on("end", () => {
		const remainder = buffer.replace(/\r$/, "");
		buffer = "";
		if (remainder.length > 0) {
			onLine(remainder);
		}
		if (onEnd) onEnd();
	});
}

export async function runProxy({
	input = process.stdin,
	output = process.stdout,
	errorOutput = process.stderr,
	resolveTarget = resolveJetBrainsTarget,
	spawnProcess = spawn,
	exit = (code) => process.exit(code),
} = {}) {
	const log = (message) => {
		errorOutput.write(`${message}\n`);
	};

	const standbyHandle = createStandbyResponder(output);
	let mode = "initializing"; // "initializing" | "standby" | "forwarding"
	const pendingLines = [];
	const initialClientLines = [];
	let upstreamResponded = false;
	let child = null;
	let inputEnded = false;
	let closed = false;

	function terminateChild() {
		if (!child || child.killed) return;
		try {
			child.stdin?.end();
		} catch {}
		try {
			child.kill("SIGTERM");
		} catch {}
	}

	function enterStandby(replayInitialLines = false) {
		if (mode === "standby") return;
		mode = "standby";
		child = null;

		if (replayInitialLines) {
			const replay = initialClientLines.splice(0, initialClientLines.length);
			for (const line of replay) {
				standbyHandle(line);
			}
		}

		const queued = pendingLines.splice(0, pendingLines.length);
		for (const line of queued) {
			standbyHandle(line);
		}

		if (inputEnded && !closed) {
			closed = true;
			exit(0);
		}
	}

	function forwardToChild(line) {
		if (!upstreamResponded) {
			initialClientLines.push(line);
		}
		if (child && child.stdin && !child.stdin.destroyed) {
			child.stdin.write(`${line}\n`);
		}
	}

	attachLineReader(
		input,
		(line) => {
			if (mode === "initializing") {
				pendingLines.push(line);
			} else if (mode === "standby") {
				standbyHandle(line);
			} else if (mode === "forwarding") {
				forwardToChild(line);
			}
		},
		() => {
			inputEnded = true;
			if (mode === "forwarding") {
				terminateChild();
			} else if (mode === "standby" && !closed) {
				closed = true;
				exit(0);
			}
		},
	);

	let target;
	try {
		target = await resolveTarget({ logger: log });
	} catch (error) {
		log(`[jetbrains-mcp] ${error.message}`);
		closed = true;
		exit(1);
		return;
	}

	if (!target) {
		enterStandby(false);
		return;
	}

	try {
		child = spawnProcess(target.command, target.args, {
			env: target.env,
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
		});
	} catch (error) {
		log(`[jetbrains-mcp] Failed to launch JetBrains MCP bridge (${target.command}): ${error.message}`);
		enterStandby(false);
		return;
	}

	mode = "forwarding";

	child.stderr?.on("data", (chunk) => {
		errorOutput.write(chunk);
	});

	child.stdin?.on("error", () => {
		// Child exited before consuming buffered stdin; handled by exit/error listeners.
	});

	attachLineReader(child.stdout, (line) => {
		if (!upstreamResponded) {
			upstreamResponded = true;
			initialClientLines.length = 0;
		}
		output.write(`${line}\n`);
	});

	child.on("error", (error) => {
		if (!upstreamResponded) {
			log(`[jetbrains-mcp] JetBrains MCP bridge failed before handshake: ${error.message}; switching to quiet standby.`);
			enterStandby(true);
			return;
		}
		log(`[jetbrains-mcp] JetBrains MCP bridge error: ${error.message}`);
		if (!closed) {
			closed = true;
			exit(1);
		}
	});

	// Use "close" rather than "exit" so all buffered stdout/stderr chunks flush before teardown.
	child.on("close", (code, signal) => {
		if (!upstreamResponded && !inputEnded) {
			log(
				`[jetbrains-mcp] JetBrains MCP bridge exited before handshake ` +
				`(code=${code ?? "null"}, signal=${signal ?? "null"}); switching to quiet standby.`,
			);
			enterStandby(true);
			return;
		}
		if (!closed) {
			closed = true;
			exit(typeof code === "number" ? code : 0);
		}
	});

	const queued = pendingLines.splice(0, pendingLines.length);
	for (const line of queued) {
		forwardToChild(line);
	}

	if (inputEnded) {
		terminateChild();
	}

	return {
		shutdown() {
			terminateChild();
		},
	};
}

function isDirectExecution() {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
	} catch {
		return fileURLToPath(import.meta.url) === process.argv[1];
	}
}

if (isDirectExecution()) {
	let handle = null;
	const handleSignal = () => {
		handle?.shutdown();
		process.exit(0);
	};
	process.on("SIGINT", handleSignal);
	process.on("SIGTERM", handleSignal);
	handle = await runProxy();
}
