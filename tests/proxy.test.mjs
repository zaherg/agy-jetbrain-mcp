import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runProxy } from "../scripts/proxy.mjs";

function collectJsonLines(stream) {
	const messages = [];
	let buffer = "";
	stream.setEncoding("utf8");
	stream.on("data", (chunk) => {
		buffer += chunk;
		while (true) {
			const idx = buffer.indexOf("\n");
			if (idx === -1) break;
			const line = buffer.slice(0, idx).replace(/\r$/, "");
			buffer = buffer.slice(idx + 1);
			if (line.length > 0) {
				messages.push(JSON.parse(line));
			}
		}
	});
	return messages;
}

async function waitForCount(arr, count, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (arr.length < count) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${count} messages (got ${arr.length})`);
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

test("proxy enters quiet standby and returns zero tools when no JetBrains IDE is running", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const errorOutput = new PassThrough();
	const responses = collectJsonLines(output);
	let exitCode = null;

	const runPromise = runProxy({
		input,
		output,
		errorOutput,
		resolveTarget: async () => null,
		exit: (code) => {
			exitCode = code;
		},
	});

	// Send initialize even before resolveTarget finishes to verify startup buffering.
	input.write(
		`${JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
		})}\n`,
	);
	input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
	input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
	input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`);
	input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "any" } })}\n`);

	await runPromise;
	await waitForCount(responses, 4);

	assert.equal(responses[0].id, 1);
	assert.equal(responses[0].result.protocolVersion, "2025-03-26");
	assert.equal(responses[0].result.serverInfo.name, "jetbrains-mcp-standby");

	assert.equal(responses[1].id, 2);
	assert.deepEqual(responses[1].result, { tools: [] });

	assert.equal(responses[2].id, 3);
	assert.deepEqual(responses[2].result, {});

	assert.equal(responses[3].id, 4);
	assert.equal(responses[3].result.isError, true);

	input.end();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(exitCode, 0);
});

test("proxy transparently forwards JSON-RPC messages to a running JetBrains stdio MCP bridge", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const errorOutput = new PassThrough();
	const responses = collectJsonLines(output);
	let exitCode = null;

	const mockBridgeScript = `
		process.stdin.setEncoding("utf8");
		let buf = "";
		process.stdin.on("data", (chunk) => {
			buf += chunk;
			while (true) {
				const i = buf.indexOf("\\n");
				if (i === -1) break;
				const line = buf.slice(0, i).trim();
				buf = buf.slice(i + 1);
				if (!line) continue;
				const msg = JSON.parse(line);
				if (msg.method === "initialize") {
					process.stdout.write(JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							protocolVersion: msg.params.protocolVersion,
							capabilities: { tools: {} },
							serverInfo: { name: "mock-jetbrains", version: "2026.3" }
						}
					}) + "\\n");
				} else if (msg.method === "tools/list") {
					process.stdout.write(JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							tools: [{ name: "get_file_problems", description: "port=" + process.env.IJ_MCP_SERVER_PORT }]
						}
					}) + "\\n");
				}
			}
		});
	`;

	const handle = await runProxy({
		input,
		output,
		errorOutput,
		resolveTarget: async () => ({
			ide: { bundleId: "com.jetbrains.PhpStorm", name: "PhpStorm", pid: 42 },
			port: 64442,
			command: process.execPath,
			args: ["-e", mockBridgeScript],
			env: { ...process.env, IJ_MCP_SERVER_PORT: "64442" },
		}),
		exit: (code) => {
			exitCode = code;
		},
	});

	input.write(
		`${JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-03-26" },
		})}\n`,
	);
	input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);

	await waitForCount(responses, 2);
	assert.equal(responses[0].result.serverInfo.name, "mock-jetbrains");
	assert.equal(responses[1].result.tools[0].name, "get_file_problems");
	assert.equal(responses[1].result.tools[0].description, "port=64442");

	input.end();
	handle?.shutdown();
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.notEqual(exitCode, null);
});

test("proxy falls back to quiet standby if JetBrains stdio bridge exits before responding to initialize", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const errorOutput = new PassThrough();
	const responses = collectJsonLines(output);
	let stderrText = "";
	errorOutput.setEncoding("utf8");
	errorOutput.on("data", (chunk) => {
		stderrText += chunk;
	});

	await runProxy({
		input,
		output,
		errorOutput,
		resolveTarget: async () => ({
			ide: { bundleId: "com.jetbrains.PhpStorm", name: "PhpStorm", pid: 42 },
			port: 64442,
			command: process.execPath,
			args: ["-e", "process.exit(1)"],
			env: { ...process.env, IJ_MCP_SERVER_PORT: "64442" },
		}),
		exit: () => {},
	});

	input.write(
		`${JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-03-26" },
		})}\n`,
	);
	input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);

	await waitForCount(responses, 2);
	assert.equal(responses[0].result.serverInfo.name, "jetbrains-mcp-standby");
	assert.deepEqual(responses[1].result, { tools: [] });
	assert.match(stderrText, /switching to quiet standby/);

	input.end();
});

test("proxy exits non-zero and logs error when user config fails validation", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const errorOutput = new PassThrough();
	let stderrText = "";
	errorOutput.setEncoding("utf8");
	errorOutput.on("data", (chunk) => {
		stderrText += chunk;
	});
	let exitCode = null;

	await runProxy({
		input,
		output,
		errorOutput,
		resolveTarget: async () => {
			throw new Error("Invalid JetBrains MCP config in /tmp/bad.json: unknown key");
		},
		exit: (code) => {
			exitCode = code;
		},
	});

	assert.equal(exitCode, 1);
	assert.match(stderrText, /Invalid JetBrains MCP config/);
	input.end();
});
