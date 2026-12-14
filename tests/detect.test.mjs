import assert from "node:assert/strict";
import test from "node:test";
import {
	detectRunningJetBrainsIdes,
	discoverListeningPortsForPid,
	isJetBrainsIdeBundleId,
	loadOptionalConfig,
	parseLsofListeningPorts,
	pickJetBrainsMcpPort,
	prioritizeRunningIdes,
	resolveJetBrainsTarget,
	validateConfig,
} from "../scripts/detect.mjs";

test("isJetBrainsIdeBundleId matches release and EAP JetBrains IDEs and rejects non-IDE apps", () => {
	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.PhpStorm"), true);
	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.PhpStorm-EAP"), true);
	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.intellij"), true);
	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.intellij.ce"), true);
	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.intellij.EAP"), true);
	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.WebStorm"), true);
	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.pycharm.community"), true);
	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.goland"), true);
	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.rustrover-EAP"), true);
	assert.equal(isJetBrainsIdeBundleId("com.google.android.studio"), true);

	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.toolbox"), false);
	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.gateway"), false);
	assert.equal(isJetBrainsIdeBundleId("com.jetbrains.fleet"), false);
	assert.equal(isJetBrainsIdeBundleId("com.apple.Terminal"), false);
	assert.equal(isJetBrainsIdeBundleId(""), false);
});

test("parseLsofListeningPorts extracts unique sorted loopback ports only", () => {
	const sample = [
		"p1234",
		"f10",
		"n127.0.0.1:63342",
		"f11",
		"n127.0.0.1:64442",
		"f12",
		"n[::1]:64342",
		"f13",
		"n192.168.1.5:64343",
		"f14",
		"n*:64345",
		"f15",
		"n127.0.0.1:64442",
	].join("\n");

	assert.deepEqual(parseLsofListeningPorts(sample), [63342, 64342, 64345, 64442]);
});

test("pickJetBrainsMcpPort ignores built-in web server port 63342 and prefers 64342 then 64442", () => {
	assert.equal(pickJetBrainsMcpPort([63342]), null);
	assert.equal(pickJetBrainsMcpPort([63342, 64442]), 64442);
	assert.equal(pickJetBrainsMcpPort([63342, 64442, 64342]), 64342);
	assert.equal(pickJetBrainsMcpPort([63342, 64344, 64343]), 64343);
});

test("prioritizeRunningIdes prefers configured bundle ID, then active IDE", () => {
	const ides = [
		{ bundleId: "com.jetbrains.WebStorm", active: false },
		{ bundleId: "com.jetbrains.PhpStorm", active: true },
		{ bundleId: "com.jetbrains.intellij", active: false },
	];

	assert.deepEqual(
		prioritizeRunningIdes(ides, null).map((i) => i.bundleId),
		["com.jetbrains.PhpStorm", "com.jetbrains.WebStorm", "com.jetbrains.intellij"],
	);
	assert.deepEqual(
		prioritizeRunningIdes(ides, "com.jetbrains.intellij").map((i) => i.bundleId),
		["com.jetbrains.intellij", "com.jetbrains.PhpStorm", "com.jetbrains.WebStorm"],
	);
});

test("validateConfig accepts valid config and rejects unknown keys or invalid ports", () => {
	const valid = validateConfig(
		{
			preferredBundleId: "com.jetbrains.PhpStorm",
			port: 64442,
			ports: { "com.jetbrains.PhpStorm": 64442, intellij: "64342" },
			command: "/Applications/PhpStorm.app/Contents/MacOS/phpstorm",
			args: ["stdioMcpServer"],
			env: { FOO: "bar" },
		},
		"/tmp/config.json",
	);

	assert.equal(valid.port, 64442);
	assert.equal(valid.ports["com.jetbrains.phpstorm"], 64442);
	assert.equal(valid.ports.intellij, 64342);

	assert.throws(() => validateConfig({ unknownKey: true }, "/tmp/config.json"), /unknown key/);
	assert.throws(() => validateConfig({ port: 70000 }, "/tmp/config.json"), /port must be/);
	assert.throws(() => validateConfig({ args: [123] }, "/tmp/config.json"), /args must be/);
});

test("loadOptionalConfig returns null when absent and throws when explicit JETBRAINS_MCP_CONFIG is missing", () => {
	const missing = loadOptionalConfig({}, "/Users/tester", {
		existsSync: () => false,
		readFileSync: () => {
			throw new Error("should not read");
		},
	});
	assert.equal(missing.config, null);

	assert.throws(
		() =>
			loadOptionalConfig(
				{ JETBRAINS_MCP_CONFIG: "/tmp/nonexistent.json" },
				"/Users/tester",
				{ existsSync: () => false, readFileSync: () => "" },
			),
		/not found/,
	);
});

test("detectRunningJetBrainsIdes returns empty on non-macOS and filters out Toolbox on macOS", async () => {
	assert.deepEqual(
		await detectRunningJetBrainsIdes({ platform: "linux" }),
		[],
	);

	const ides = await detectRunningJetBrainsIdes({
		platform: "darwin",
		runCommand: async () => ({
			stdout: JSON.stringify([
				{
					bundleId: "com.jetbrains.toolbox",
					name: "JetBrains Toolbox",
					pid: 100,
					executablePath: "/Applications/JetBrains Toolbox.app/Contents/MacOS/jetbrains-toolbox",
					active: false,
				},
				{
					bundleId: "com.jetbrains.PhpStorm",
					name: "PhpStorm",
					pid: 200,
					executablePath: "/Users/tester/Applications/PhpStorm.app/Contents/MacOS/phpstorm",
					active: true,
				},
			]),
		}),
	});

	assert.equal(ides.length, 1);
	assert.equal(ides[0].bundleId, "com.jetbrains.PhpStorm");
});

test("discoverListeningPortsForPid handles lsof exit code 1 as empty port list", async () => {
	const err = Object.assign(new Error("no matching sockets"), { code: 1, stdout: "" });
	const ports = await discoverListeningPortsForPid(200, async () => {
		throw err;
	});
	assert.deepEqual(ports, []);
});

test("resolveJetBrainsTarget skips an IDE without MCP listening and connects to the IDE with MCP active", async () => {
	const target = await resolveJetBrainsTarget({
		platform: "darwin",
		env: {},
		home: "/Users/tester",
		fsDeps: { existsSync: () => false, readFileSync: () => "" },
		runCommand: async (file, args) => {
			if (file === "/usr/bin/osascript") {
				return {
					stdout: JSON.stringify([
						{
							bundleId: "com.jetbrains.intellij",
							name: "IntelliJ IDEA",
							pid: 111,
							executablePath: "/Applications/IntelliJ IDEA.app/Contents/MacOS/idea",
							active: true,
						},
						{
							bundleId: "com.jetbrains.PhpStorm",
							name: "PhpStorm",
							pid: 222,
							executablePath: "/Users/tester/Applications/PhpStorm.app/Contents/MacOS/phpstorm",
							active: false,
						},
					]),
				};
			}
			if (file === "/usr/sbin/lsof" && args.includes("111")) {
				return { stdout: "p111\nf10\nn127.0.0.1:63342\n" };
			}
			if (file === "/usr/sbin/lsof" && args.includes("222")) {
				return { stdout: "p222\nf10\nn127.0.0.1:63342\nf11\nn127.0.0.1:64442\n" };
			}
			throw new Error(`unexpected command: ${file}`);
		},
	});

	assert.ok(target);
	assert.equal(target.ide.bundleId, "com.jetbrains.PhpStorm");
	assert.equal(target.port, 64442);
	assert.equal(target.command, "/Users/tester/Applications/PhpStorm.app/Contents/MacOS/phpstorm");
	assert.deepEqual(target.args, ["stdioMcpServer"]);
	assert.equal(target.env.IJ_MCP_SERVER_PORT, "64442");
});
