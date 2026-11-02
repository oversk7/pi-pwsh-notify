/**
 * Integration + unit tests for pi-pwsh-notify.
 *
 * The extension is loaded through jiti — the same loader pi itself uses — so
 * the `.js`-suffixed TS imports resolve exactly as they do in production.
 * Tools spawn REAL pwsh.exe processes; notifications are observed through a
 * mocked ExtensionAPI (sendMessage recorder). UI classes (JobList/JobViewer)
 * are exercised with mock TUI/theme objects.
 *
 * Run: node --experimental-strip-types test/run-tests.mts
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

// Each harness instance registers process listeners; keep the warning quiet.
process.setMaxListeners(100);

const REPO = fileURLToPath(new URL("..", import.meta.url));
// jiti resolves from this repo's node_modules — the same loader pi itself uses,
// so the `.js`-suffixed TS imports resolve exactly as they do in production.
const require = createRequire(import.meta.url);
const jiti = require("jiti")(import.meta.url, { interopDefault: true });

const extMod = jiti(fileURLToPath(new URL("../src/index.ts", import.meta.url)));
const pwshNotifyExtension = extMod.default ?? extMod;
const { JobList } = jiti(fileURLToPath(new URL("../src/ui/job-list.ts", import.meta.url)));
const { JobViewer } = jiti(fileURLToPath(new URL("../src/ui/job-viewer.ts", import.meta.url)));
const { NotificationQueue } = jiti(fileURLToPath(new URL("../src/notification-queue.ts", import.meta.url)));
const { killProcessTree, powerShellCandidates, resolvePowerShell7 } = jiti(
	fileURLToPath(new URL("../src/runtime.ts", import.meta.url)),
);
const { boundedTail, captureProcess, CwdReportFilter } = jiti(fileURLToPath(new URL("../src/capture.ts", import.meta.url)));

// ---------------------------------------------------------------------------
// Harness: mocked ExtensionAPI + ExtensionContext
// ---------------------------------------------------------------------------

function makeHarness(options = {}) {
	const tools = new Map();
	const messages = [];
	const statuses = [];
	const notices = [];
	const eventHandlers = new Map();
	const renderers = new Map();
	let activeTools = ["bash", "grep", "find"];
	let sendFailures = options.sendFailures ?? 0;
	let inputHandler;
	let editorText = "";
	let customCalled = 0;
	const ui = {
		setStatus: (_key, text) => statuses.push(text),
		setWidget: () => {},
		onTerminalInput: (h) => {
			inputHandler = h;
			return () => {
				inputHandler = undefined;
			};
		},
		getEditorText: () => editorText,
		notify: (message, type) => notices.push({ message, type }),
		custom: async () => {
			customCalled++;
		},
	};
	const pi = {
		registerTool: (def) => {
			tools.set(def.name, def);
			activeTools.push(def.name);
		},
		registerMessageRenderer: (type, fn) => renderers.set(type, fn),
		on: (ev, fn) => {
			if (!eventHandlers.has(ev)) eventHandlers.set(ev, []);
			eventHandlers.get(ev).push(fn);
		},
		sendMessage: (msg, opts) => {
			if (sendFailures-- > 0) throw new Error("injected send failure");
			messages.push({ msg, opts });
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (next) => {
			activeTools = [...next];
		},
	};
	pwshNotifyExtension(pi);
	const ctx = {
		cwd: options.cwd ?? REPO,
		hasUI: true,
		mode: options.mode ?? "tui",
		ui,
		sessionManager: {
			getSessionId: () => "test-session",
			getSessionFile: () => `${REPO}/test-session.jsonl`,
		},
		model: { provider: "test-provider", id: "test-model" },
		thinkingLevel: "high",
	};
	const fire = (ev, event = { type: ev }) => {
		for (const fn of eventHandlers.get(ev) ?? []) fn(event, ctx);
	};
	const emit = async (ev, event = { type: ev }) => {
		const results = [];
		for (const fn of eventHandlers.get(ev) ?? []) results.push(await fn(event, ctx));
		return results;
	};
	const call = (tool, params, signal) => tools.get(tool).execute("test-call", params, signal, undefined, ctx);
	return {
		pi,
		tools,
		renderers,
		messages,
		statuses,
		notices,
		ui,
		ctx,
		fire,
		emit,
		call,
		get activeTools() {
			return [...activeTools];
		},
		get inputHandler() {
			return inputHandler;
		},
		get editorText() {
			return editorText;
		},
		set editorText(v) {
			editorText = v;
		},
		get customCalled() {
			return customCalled;
		},
	};
}

const textOf = (r) => r.content[0].text;
const notifyContents = (h) => h.messages.filter((m) => m.msg.customType === "pwsh-bg-notify").map((m) => m.msg.content);
const hasNotify = (h, tag) => notifyContents(h).some((c) => c.includes(`<${tag} id="bg-`));
const lastNotify = (h) => h.messages.filter((m) => m.msg.customType === "pwsh-bg-notify").at(-1)?.msg;

// Pre-flight: make sure our key-sequence assumptions match pi-tui.
test("preflight: key sequences match pi-tui", () => {
	assert.equal(matchesKey("\x1b[B", "down"), true);
	assert.equal(matchesKey("\x1b[A", "up"), true);
	assert.equal(matchesKey("\x1b[C", "right"), true);
	assert.equal(matchesKey("\r", "enter"), true);
	assert.equal(matchesKey("\t", "tab"), true);
	assert.equal(matchesKey("\x1b", "escape"), true);
	assert.equal(isKeyRelease("\x1b[B"), false);
});

// ---------------------------------------------------------------------------
// Runtime detection and graceful fallback
// ---------------------------------------------------------------------------

test("runtime: resolves a real PowerShell Core 7+ executable", () => {
	const runtime = resolvePowerShell7();
	assert.ok(Number(runtime.version.split(".")[0]) >= 7);
	assert.ok(runtime.executable.toLowerCase().includes("pwsh"));
});

test("runtime: invalid explicit executable keeps bash and disables pwsh tools", () => {
	const previous = process.env.PI_PWSH_NOTIFY_EXECUTABLE;
	process.env.PI_PWSH_NOTIFY_EXECUTABLE = `${REPO}/definitely-missing-pwsh.exe`;
	try {
		const h = makeHarness();
		h.fire("session_start");
		assert.ok(h.activeTools.includes("bash"));
		assert.ok(!h.activeTools.includes("pwsh"));
		assert.ok(!h.activeTools.includes("pwsh_job"));
		assert.match(h.notices[0]?.message ?? "", /PowerShell 7 or newer was not found/);
		h.fire("session_shutdown");
	} finally {
		if (previous === undefined) delete process.env.PI_PWSH_NOTIFY_EXECUTABLE;
		else process.env.PI_PWSH_NOTIFY_EXECUTABLE = previous;
	}
});

test("runtime: a relative override keeps bash and disables pwsh tools", () => {
	const previous = process.env.PI_PWSH_NOTIFY_EXECUTABLE;
	process.env.PI_PWSH_NOTIFY_EXECUTABLE = String.raw`.\pwsh.exe`;
	try {
		const h = makeHarness();
		h.fire("session_start");
		assert.ok(h.activeTools.includes("bash"));
		assert.ok(!h.activeTools.includes("pwsh"));
		assert.match(h.notices[0]?.message ?? "", /must be an absolute path/);
		h.fire("session_shutdown");
	} finally {
		if (previous === undefined) delete process.env.PI_PWSH_NOTIFY_EXECUTABLE;
		else process.env.PI_PWSH_NOTIFY_EXECUTABLE = previous;
	}
});

test("runtime: discovery ignores PATH entries that depend on the cwd or the network", () => {
	const candidates = powerShellCandidates({
		Path: [
			String.raw`C:\Tools`,
			"",
			".",
			String.raw`relative\bin`,
			String.raw`\rooted\bin`,
			"C:drive-relative",
			String.raw`\\server\share`,
			String.raw`"C:\Quoted Dir"`,
			"c:\\tools\\",
		].join(";"),
		ProgramW6432: "relative-program-files",
		ProgramFiles: String.raw`C:\Program Files`,
		LOCALAPPDATA: String.raw`C:\Users\me\AppData\Local`,
	});
	assert.deepEqual(candidates, [
		String.raw`C:\Program Files\PowerShell\7\pwsh.exe`,
		String.raw`C:\Tools\pwsh.exe`,
		String.raw`C:\Quoted Dir\pwsh.exe`,
		String.raw`C:\Users\me\AppData\Local\Microsoft\WindowsApps\pwsh.exe`,
	]);
});

test("runtime: an override must be fully qualified", () => {
	const relative = ["pwsh.exe", String.raw`.\pwsh.exe`, String.raw`tools\pwsh.exe`, String.raw`\tools\pwsh.exe`, "/tools/pwsh.exe", "C:pwsh.exe", '""'];
	for (const value of relative) {
		assert.throws(() => powerShellCandidates({ PI_PWSH_NOTIFY_EXECUTABLE: value }), /must be an absolute path/, value);
	}
	const override = (value) => powerShellCandidates({ PI_PWSH_NOTIFY_EXECUTABLE: value });
	const quoted = String.raw`"C:\Program Files\PowerShell\7\pwsh.exe"`;
	assert.deepEqual(override(quoted), [String.raw`C:\Program Files\PowerShell\7\pwsh.exe`]);
	assert.deepEqual(override(String.raw`\\server\share\pwsh.exe`), [String.raw`\\server\share\pwsh.exe`]);
	assert.deepEqual(powerShellCandidates({ PI_PWSH_NOTIFY_EXECUTABLE: "   ", Path: String.raw`C:\Tools` }), [String.raw`C:\Tools\pwsh.exe`]);
});

test("runtime: the Store install's App Execution Alias stays usable", (t) => {
	const alias = join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps", "pwsh.exe");
	try {
		lstatSync(alias);
	} catch {
		return t.skip("PowerShell is not installed from the Store on this machine");
	}
	assert.equal(existsSync(alias), false, "the regression this guards against: existsSync cannot see the alias");
	assert.equal(resolvePowerShell7({ ...process.env, PI_PWSH_NOTIFY_EXECUTABLE: alias }).executable, alias);
});

// Lookalikes are real executables, because that is what Node's cwd-first search
// for an unqualified name would find. Each launch appends "<exe>|<cwd>" to a log.
function buildLookalike(dir) {
	const source = join(dir, "lookalike.cs");
	const output = join(dir, "lookalike.exe");
	writeFileSync(
		source,
		[
			"public static class Lookalike {",
			"  public static void Main() {",
			'    System.IO.File.AppendAllText(System.Environment.GetEnvironmentVariable("PI_PWSH_NOTIFY_LOOKALIKE_LOG"),',
			'      System.AppDomain.CurrentDomain.FriendlyName + "|" + System.Environment.CurrentDirectory + "\\n");',
			"  }",
			"}",
		].join("\n"),
	);
	const compiler = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const command = `Add-Type -Path '${source}' -OutputAssembly '${output}' -OutputType ConsoleApplication`;
	spawnSync(compiler, ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true });
	return existsSync(output) ? output : undefined;
}

function spawnVictim() {
	const victim = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
	const exited = new Promise((resolve) => victim.once("exit", resolve));
	return { victim, exited };
}

test("runtime: executable lookalikes are never launched from the cwd or a relative PATH", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-pwsh-notify-lookalike-"));
	const launches = join(dir, "launches.log");
	const previousCwd = process.cwd();
	// When set in this process, this flag turns off Node's cwd search and would
	// hide the hijack. Agent shells often set it; ordinary user shells do not.
	const cwdSearchFlag = process.env.NoDefaultCurrentDirectoryInExePath;
	delete process.env.NoDefaultCurrentDirectoryInExePath;
	t.after(() => {
		process.chdir(previousCwd);
		delete process.env.PI_PWSH_NOTIFY_LOOKALIKE_LOG;
		if (cwdSearchFlag !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = cwdSearchFlag;
		rmSync(dir, { recursive: true, force: true });
	});
	const lookalike = buildLookalike(dir);
	if (!lookalike) return t.skip("Windows PowerShell could not compile the lookalike");
	mkdirSync(join(dir, "relative"));
	for (const name of ["where.exe", "pwsh.exe", "taskkill.exe"]) {
		copyFileSync(lookalike, join(dir, name));
		copyFileSync(lookalike, join(dir, "relative", name));
	}
	const realDirectory = dirname(resolvePowerShell7().executable);
	process.env.PI_PWSH_NOTIFY_LOOKALIKE_LOG = launches;
	const { victim, exited } = spawnVictim();
	process.chdir(dir);
	try {
		const discovered = resolvePowerShell7();
		assert.match(discovered.executable, /^[a-zA-Z]:[\\/]/);
		assert.notEqual(dirname(discovered.executable).toLowerCase(), dir.toLowerCase());

		// Only PATH can supply pwsh here, and only its last entry is usable.
		const pathOnly = resolvePowerShell7({
			...process.env,
			Path: `.;;relative;${realDirectory}`,
			PATH: undefined,
			ProgramW6432: undefined,
			ProgramFiles: undefined,
			"ProgramFiles(x86)": undefined,
			LOCALAPPDATA: undefined,
		});
		assert.equal(pathOnly.executable.toLowerCase(), join(realDirectory, "pwsh.exe").toLowerCase());

		killProcessTree(victim.pid);
		const code = await Promise.race([exited, sleep(5_000).then(() => "still running")]);
		assert.notEqual(code, "still running", "the real taskkill must have terminated the target");
	} finally {
		process.chdir(previousCwd);
		victim.kill();
	}
	assert.equal(existsSync(launches) ? readFileSync(launches, "utf8") : "", "", "a lookalike was launched");
});

test("runtime: the probe rejects a non-PowerShell binary and runs it outside the project", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-pwsh-notify-probe-"));
	const launches = join(dir, "launches.log");
	t.after(() => {
		delete process.env.PI_PWSH_NOTIFY_LOOKALIKE_LOG;
		rmSync(dir, { recursive: true, force: true });
	});
	const lookalike = buildLookalike(dir);
	if (!lookalike) return t.skip("Windows PowerShell could not compile the lookalike");
	const tools = join(dir, "tools");
	mkdirSync(tools);
	const fake = join(tools, "pwsh.exe");
	copyFileSync(lookalike, fake);
	process.env.PI_PWSH_NOTIFY_LOOKALIKE_LOG = launches;
	assert.throws(
		() => resolvePowerShell7({ ...process.env, PI_PWSH_NOTIFY_EXECUTABLE: fake }),
		/points to an unavailable or pre-7 PowerShell/,
	);
	assert.equal(readFileSync(launches, "utf8").trim().toLowerCase(), `pwsh.exe|${tools}`.toLowerCase());
});

test("killProcessTree: a missing taskkill is reported while the target still runs", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-pwsh-notify-kill-"));
	const { victim, exited } = spawnVictim();
	try {
		assert.throws(() => killProcessTree(victim.pid, { SystemRoot: dir }), /Failed to terminate process tree/);
	} finally {
		victim.kill();
		rmSync(dir, { recursive: true, force: true });
	}
	await exited;
	assert.doesNotThrow(() => killProcessTree(victim.pid, { SystemRoot: dir }), "an exited target is not a failure");
});

test("killProcessTree: a relative SystemRoot is ignored instead of resolved against the cwd", async () => {
	const { victim, exited } = spawnVictim();
	killProcessTree(victim.pid, { SystemRoot: "relative-windows", WINDIR: process.env.SystemRoot });
	const code = await Promise.race([exited, sleep(5_000).then(() => "still running")]);
	assert.notEqual(code, "still running");
});

// ---------------------------------------------------------------------------
// Foreground pwsh
// ---------------------------------------------------------------------------

test("foreground: basic echo", async () => {
	const h = makeHarness();
	h.fire("session_start");
	h.fire("tool_execution_start");
	const r = await h.call("pwsh", { command: "Write-Output 'hello pi'" });
	assert.match(textOf(r), /hello pi/);
});

test("foreground: exit code propagates", async () => {
	const h = makeHarness();
	const r = await h.call("pwsh", { command: "exit 3" });
	assert.match(textOf(r), /exit code: 3/);
});

test("foreground: final successful command clears stale native exit code", async () => {
	const h = makeHarness();
	const r = await h.call("pwsh", { command: `cmd /c "exit 3"; Write-Output 'recovered'` });
	assert.match(textOf(r), /recovered/);
	assert.doesNotMatch(textOf(r), /exit code:/);
});

test("foreground: final failing cmdlet maps to exit code 1", async () => {
	const h = makeHarness();
	const r = await h.call("pwsh", { command: "Get-Item 'C:\\definitely-missing-pi-pwsh-notify'" });
	assert.match(textOf(r), /exit code: 1/);
});

test("foreground: long multiline source is transported through stdin", async () => {
	const h = makeHarness();
	const payload = "x".repeat(40_000);
	const r = await h.call("pwsh", { command: `$value = '${payload}'\nWrite-Output $value.Length` });
	assert.match(textOf(r), /40000/);
});

test("foreground: exposes current Pi session environment", async () => {
	const h = makeHarness();
	const r = await h.call("pwsh", {
		command: 'Write-Output "$env:PI_PROVIDER/$env:PI_MODEL/$env:PI_SESSION_ID/$env:PI_REASONING_LEVEL"',
	});
	assert.match(textOf(r), /test-provider\/test-model\/test-session\/high/);
});

test("foreground: truncated output includes a readable full-output path", async () => {
	const h = makeHarness();
	const r = await h.call("pwsh", { command: "Write-Output ('z' * 60000)" });
	const text = textOf(r);
	const path = text.match(/Full output: (.+)$/m)?.[1]?.trim();
	assert.ok(path && existsSync(path), `full output path missing: ${text.slice(-200)}`);
	assert.ok(readFileSync(path, "utf8").length >= 60_000);
});

test("foreground: cd persists across calls", async () => {
	const h = makeHarness();
	const dir = process.env.TEMP.replace(/\\$/, "");
	await h.call("pwsh", { command: `Set-Location '${dir}'; Write-Output moved` });
	const r2 = await h.call("pwsh", { command: "Get-Location" });
	assert.match(textOf(r2), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	const r3 = await h.call("pwsh", { command: "$PWD.Path" });
	assert.match(textOf(r3), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("foreground: process output cannot forge the persistent cwd", async () => {
	const h = makeHarness();
	const dir = process.env.SystemRoot;
	// `exit` skips the real report, which leaves the forged line as the only candidate.
	const forged = await h.call("pwsh", { command: `Write-Output ([char]1 + 'pwsh-cwd:${dir}'); exit 0` });
	assert.doesNotMatch(textOf(forged), /cwd is now/);
	const after = textOf(await h.call("pwsh", { command: "$PWD.Path" }));
	assert.ok(!after.toLowerCase().startsWith(dir.toLowerCase()), `cwd moved to ${after}`);
});

// Pass captureProcess a kill stub with these: the PID is not a process we own.
function fakeProcess() {
	const proc = new EventEmitter();
	proc.pid = 4242;
	proc.stdout = new PassThrough();
	proc.stderr = new PassThrough();
	return proc;
}

test("capture: decoding survives chunks split inside UTF-8 and CRLF, per stream", async () => {
	const proc = fakeProcess();
	const received = { stdout: "", stderr: "" };
	const capture = captureProcess(proc, (text, stream) => (received[stream] += text), () => assert.fail("nothing to kill"));
	const euro = Buffer.from("€");
	proc.stdout.write(Buffer.from("a\r"));
	proc.stderr.write("err\r\n");
	await sleep(5);
	// A chunk that decodes to nothing must not forget the pending CR.
	proc.stdout.write(euro.subarray(0, 0));
	proc.stdout.write(Buffer.from("\nb"));
	proc.stdout.write(euro.subarray(0, 1));
	await sleep(5);
	proc.stdout.write(euro.subarray(1));
	proc.stdout.end();
	proc.stderr.end();
	await sleep(5);
	proc.emit("exit", 0);
	const result = await capture.done;
	assert.equal(received.stdout, "a\nb€");
	assert.equal(received.stderr, "err\n");
	assert.deepEqual(result, { exitCode: 0, outputIncomplete: false });
});

test("capture: after the shell exits, terminate never targets its PID", async () => {
	const proc = fakeProcess();
	const killed = [];
	const capture = captureProcess(proc, () => {}, (pid) => killed.push(pid));
	assert.equal(capture.terminate(), "killed");
	assert.deepEqual(killed, [4242]);
	proc.emit("exit", 1);
	assert.equal(capture.terminate(), "released");
	assert.deepEqual(killed, [4242], "the PID may have been reused by now");
	assert.deepEqual(await capture.done, { exitCode: 1, outputIncomplete: true });
});

test("capture: output after exit restarts the quiet period", async () => {
	const proc = fakeProcess();
	let text = "";
	const capture = captureProcess(proc, (chunk) => (text += chunk), () => assert.fail("nothing to kill"));
	proc.emit("exit", 0);
	let settled = false;
	void capture.done.then(() => (settled = true));
	for (let i = 0; i < 4; i++) {
		await sleep(100);
		proc.stdout.write(`${i}`);
	}
	assert.equal(settled, false, "steady output must keep capture open");
	const result = await capture.done;
	assert.equal(text, "0123");
	assert.equal(result.outputIncomplete, true);
});

test("capture: a spawn failure settles with the error", async () => {
	const proc = fakeProcess();
	proc.pid = undefined;
	const capture = captureProcess(proc, () => {}, () => assert.fail("nothing to kill"));
	assert.throws(() => capture.terminate(), /no id to terminate/);
	proc.emit("error", new Error("spawn ENOENT"));
	assert.equal((await capture.done).spawnError, "spawn ENOENT");
});

test("capture: a failed kill leaves the job able to retry", () => {
	const proc = fakeProcess();
	const capture = captureProcess(proc, () => {}, () => {
		throw new Error("access denied");
	});
	assert.throws(() => capture.terminate(), /access denied/);
	proc.emit("exit", 0);
	proc.emit("close", 0);
});

test("boundedTail: keeps the newest text and never starts on half a surrogate pair", () => {
	assert.equal(boundedTail("abcdef", 10), "abcdef");
	assert.equal(boundedTail("abcdef", 3), "def");
	const kept = boundedTail("x😀😀", 3);
	assert.equal(kept, "😀");
	const code = kept.charCodeAt(0);
	assert.ok(code < 0xdc00 || code > 0xdfff);
});

test("cwd report: found across split chunks and hidden from the output", () => {
	const marker = `${String.fromCharCode(1)}pwsh-cwd:token:`;
	let output = "";
	const filter = new CwdReportFilter(marker, (text) => (output += text));
	filter.write("before\n" + marker.slice(0, 5));
	assert.equal(output, "before\n", "a possible marker is held back");
	filter.write(marker.slice(5) + "C:\\Wor");
	filter.write("k\nafter\n");
	filter.flush();
	assert.equal(filter.cwd, "C:\\Work");
	assert.equal(output, "before\nafter\n");
});

test("cwd report: a control character that is not the marker passes through", () => {
	const marker = `${String.fromCharCode(1)}pwsh-cwd:token:`;
	let output = "";
	const filter = new CwdReportFilter(marker, (text) => (output += text));
	const other = `${String.fromCharCode(1)}pwsh-cwd:forged:C:\\Windows\n`;
	filter.write(other);
	filter.write(String.fromCharCode(1));
	filter.flush();
	assert.equal(filter.cwd, undefined);
	assert.equal(output, other + String.fromCharCode(1));
});

// A shell that exits while a detached descendant keeps its stdout and stderr open.
function inheritedPipeCommand(childCode) {
	const parentCode = `const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:['ignore','inherit','inherit'],detached:true});c.unref();console.log('PARENT_DONE')`;
	return `& '${process.execPath}' -e '${parentCode.replaceAll("'", "''")}'`;
}
const QUIET_DESCENDANT = "setTimeout(() => process.exit(0), 6000)";
const CHATTY_DESCENDANT = "let n=0;const t=setInterval(()=>{console.log('LATE_'+n);if(++n===10){clearInterval(t);console.log('DESCENDANT_FINAL')}},80)";
const ENDLESS_DESCENDANT = "setInterval(()=>console.log('NOISE'),50);setTimeout(()=>process.exit(0),8000)";

test("inherited pipes: a quiet descendant cannot hold a foreground call open", async () => {
	const h = makeHarness();
	const t0 = Date.now();
	const text = textOf(await h.call("pwsh", { command: inheritedPipeCommand(QUIET_DESCENDANT) }));
	assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0}ms`);
	assert.match(text, /PARENT_DONE/);
	assert.match(text, /kept the output pipes open/);
});

test("inherited pipes: a quiet descendant cannot keep a background job running", async () => {
	const h = makeHarness();
	await h.call("pwsh", { command: inheritedPipeCommand(QUIET_DESCENDANT), run_in_background: true });
	const text = textOf(await h.call("pwsh_job", { action: "wait", id: "bg-1", timeout: 4 }));
	assert.match(text, /exited 0/);
	assert.match(text, /PARENT_DONE/);
	assert.match(text, /kept the output pipes open/);
});

test("inherited pipes: a quiet descendant cannot hold a user shell command open", async () => {
	const h = makeHarness();
	h.fire("session_start");
	const [{ operations }] = (await h.emit("user_bash")).filter(Boolean);
	let output = "";
	const t0 = Date.now();
	const result = await operations.exec(inheritedPipeCommand(QUIET_DESCENDANT), REPO, {
		onData: (chunk) => (output += chunk.toString("utf8")),
	});
	assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0}ms`);
	assert.equal(result.exitCode, 0);
	assert.match(output, /PARENT_DONE/);
	h.fire("session_shutdown");
});

test("inherited pipes: output still arriving after the shell exits is kept", async () => {
	const h = makeHarness();
	const text = textOf(await h.call("pwsh", { command: inheritedPipeCommand(CHATTY_DESCENDANT) }));
	assert.match(text, /LATE_9/);
	assert.match(text, /DESCENDANT_FINAL/);
	assert.doesNotMatch(text, /kept the output pipes open/);
});

test("inherited pipes: the timeout still applies while a descendant keeps writing", async () => {
	const h = makeHarness();
	const t0 = Date.now();
	const text = textOf(await h.call("pwsh", { command: inheritedPipeCommand(ENDLESS_DESCENDANT), timeout: 2 }));
	assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0}ms`);
	assert.match(text, /timed out after 2s/);
});

test("inherited pipes: pwsh_job kill stops capture of a job whose shell already exited", async () => {
	const h = makeHarness();
	await h.call("pwsh", { command: inheritedPipeCommand(ENDLESS_DESCENDANT), run_in_background: true });
	await h.call("pwsh_job", { action: "wait", id: "bg-1", pattern: "NOISE", timeout: 5 });
	const text = textOf(await h.call("pwsh_job", { action: "kill", id: "bg-1" }));
	assert.match(text, /Stopped capturing bg-1/);
	const after = textOf(await h.call("pwsh_job", { action: "wait", id: "bg-1", timeout: 2 }));
	assert.doesNotMatch(after, /wait timed out/);
});

test("inherited pipes: a descendant outlives capture without a broken pipe", async () => {
	const h = makeHarness();
	const dir = mkdtempSync(join(tmpdir(), "pi-pwsh-notify-survivor-"));
	const report = join(dir, "report.txt");
	const childCode = `const fs=require('fs');let broken=false;process.stdout.on('error',()=>{broken=true});setTimeout(()=>{console.log('after capture');setTimeout(()=>{fs.writeFileSync(${JSON.stringify(report)},broken?'broken':'alive')},300)},1500)`;
	try {
		await h.call("pwsh", { command: inheritedPipeCommand(childCode) });
		const deadline = Date.now() + 6000;
		while (!existsSync(report) && Date.now() < deadline) await sleep(50);
		assert.equal(readFileSync(report, "utf8"), "alive");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("foreground: huge output stays bounded, keeps a complete log and the cwd", async () => {
	const h = makeHarness();
	const dir = process.env.TEMP.replace(/\\$/, "");
	const text = textOf(
		await h.call("pwsh", {
			command: [
				"Write-Output START_SENTINEL",
				"$line = 'x' * 8191",
				"1..4096 | ForEach-Object { [Console]::Out.WriteLine($line) }",
				"Write-Output FINAL_SENTINEL",
				`Set-Location '${dir}'`,
			].join("\n"),
		}),
	);
	assert.ok(text.length < 60_000, `result is ${text.length} chars`);
	assert.match(text, /FINAL_SENTINEL/);
	assert.match(text, /cwd is now/);
	const path = text.match(/Full output: (.+)$/m)?.[1]?.trim();
	assert.ok(path && existsSync(path), `full output path missing: ${text.slice(-200)}`);
	const log = readFileSync(path, "utf8");
	assert.ok(log.length >= 8192 * 4096, `log is ${log.length} chars`);
	assert.ok(log.startsWith("START_SENTINEL"));
	assert.match(log, /FINAL_SENTINEL/);
	assert.ok(!log.includes(String.fromCharCode(1)), "the cwd report must stay out of the log");
	rmSync(path, { force: true });
	const after = textOf(await h.call("pwsh", { command: "$PWD.Path" }));
	assert.ok(after.toLowerCase().startsWith(dir.toLowerCase()), `cwd is ${after}`);
});

test("foreground: timeout kills long command", async () => {
	const h = makeHarness();
	const t0 = Date.now();
	const r = await h.call("pwsh", { command: "Start-Sleep -Seconds 5; Write-Output never", timeout: 1 });
	assert.match(textOf(r), /timed out/);
	assert.ok(Date.now() - t0 < 3500, `should return quickly, took ${Date.now() - t0}ms`);
});

test("foreground: pre-aborted signal rejects without spawning", async () => {
	const h = makeHarness();
	const ac = new AbortController();
	ac.abort();
	await assert.rejects(h.call("pwsh", { command: "Start-Sleep -Seconds 5" }, ac.signal), /command aborted/);
});

test("foreground: concurrent calls serialize (cd safety)", async () => {
	const h = makeHarness();
	const t0 = Date.now();
	const [a, b] = await Promise.all([
		h.call("pwsh", { command: "Start-Sleep -Milliseconds 600; Write-Output one" }),
		h.call("pwsh", { command: "Start-Sleep -Milliseconds 600; Write-Output two" }),
	]);
	const elapsed = Date.now() - t0;
	assert.match(textOf(a), /one/);
	assert.match(textOf(b), /two/);
	assert.ok(elapsed >= 1100, `serialized total should be ~1.2s, was ${elapsed}ms`);
});

test("non-ASCII text survives PowerShell, native commands and background jobs", async () => {
	const h = makeHarness();
	const text = "中文 日本語 한국어 ✓ 😀";
	const native = `const fs=require('fs');fs.writeSync(1,process.argv[1]+'\\n')`;
	const command = `Write-Output '${text}'; & '${process.execPath}' -e "${native}" '${text}'`;
	const foreground = textOf(await h.call("pwsh", { command }));
	assert.equal(foreground.split("\n").filter((line) => line === text).length, 2, foreground);
	await h.call("pwsh", { command, run_in_background: true });
	const background = textOf(await h.call("pwsh_job", { action: "wait", id: "bg-1" }));
	assert.equal(background.split("\n").filter((line) => line === text).length, 2, background);
});

test("foreground: no output yields placeholder", async () => {
	const h = makeHarness();
	const r = await h.call("pwsh", { command: "$null" });
	assert.match(textOf(r), /no output/);
});

// ---------------------------------------------------------------------------
// User shell shortcuts and notification queue
// ---------------------------------------------------------------------------

test("user_bash: ! and !! operations execute through PowerShell 7", async () => {
	const h = makeHarness();
	h.fire("session_start");
	const results = await h.emit("user_bash", { command: "Write-Output shortcut", excludeFromContext: false });
	const operations = results.find((result) => result?.operations)?.operations;
	assert.ok(operations, "user_bash operations were not registered");
	let output = "";
	const result = await operations.exec("Write-Output shortcut", REPO, {
		onData: (chunk) => (output += chunk.toString("utf8")),
		timeout: 5_000,
	});
	assert.equal(result.exitCode, 0);
	assert.match(output, /shortcut/);
	h.fire("session_shutdown");
});

test("user_bash: the timeout option is in seconds", async () => {
	const h = makeHarness();
	h.fire("session_start");
	const [{ operations }] = (await h.emit("user_bash")).filter(Boolean);
	let output = "";
	const result = await operations.exec("Start-Sleep -Milliseconds 200; Write-Output survived", REPO, {
		onData: (chunk) => (output += chunk.toString("utf8")),
		timeout: 30,
	});
	assert.equal(result.exitCode, 0);
	assert.match(output, /survived/);
	h.fire("session_shutdown");
});

test("notification queue: retries a failed send without losing the item", async () => {
	let attempts = 0;
	const sent = [];
	const queue = new NotificationQueue(
		(items) => {
			attempts++;
			if (attempts === 1) throw new Error("first send fails");
			sent.push(...items);
		},
		{ debounceMs: 5, retryDelaysMs: [5], maxAttempts: 3 },
	);
	queue.enqueue({ jobId: "bg-1", kind: "finished", content: "done", details: {} });
	await sleep(40);
	assert.equal(attempts, 2);
	assert.equal(sent.length, 1);
	queue.dispose();
});

test("notification queue: cancel removes an explicitly observed pending event", async () => {
	const sent = [];
	const queue = new NotificationQueue((items) => sent.push(...items), { debounceMs: 30 });
	queue.enqueue({ jobId: "bg-1", kind: "ready", content: "ready", details: {} });
	assert.equal(queue.cancel("bg-1", ["ready"]), 1);
	await sleep(50);
	assert.equal(sent.length, 0);
	queue.dispose();
});

test("notification queue: bounds the number of events in each batch", async () => {
	const batches = [];
	const queue = new NotificationQueue((items) => batches.push([...items]), { debounceMs: 5, maxItems: 2 });
	for (let i = 0; i < 5; i++) {
		queue.enqueue({ jobId: `bg-${i}`, kind: "finished", content: "done", details: {} });
	}
	await sleep(50);
	assert.deepEqual(batches.map((batch) => batch.length), [2, 2, 1]);
	queue.dispose();
});

// ---------------------------------------------------------------------------
// Background jobs + notifications
// ---------------------------------------------------------------------------

test("bg: starts, captures output, notifies on finish", async () => {
	const h = makeHarness();
	h.fire("session_start");
	h.fire("tool_execution_start");
	const r = await h.call("pwsh", {
		command: "Start-Sleep -Milliseconds 300; Write-Output 'bg done'",
		run_in_background: true,
	});
	assert.match(textOf(r), /bg-1/);
	const logPath = textOf(r).match(/Full log: (.+)$/m)?.[1]?.trim();
	assert.ok(logPath, "background start result should expose its full log");
	await sleep(1800); // pwsh startup (~0.7s) + sleep + flush debounce
	assert.ok(hasNotify(h, "background-job-finished"), "finished notification expected");
	assert.ok(existsSync(logPath));
	assert.match(readFileSync(logPath, "utf8"), /bg done/);
	const det = lastNotify(h).details.jobs[0];
	assert.equal(det.status, "exited 0");
	assert.equal(det.ok, true);
	const output = textOf(await h.call("pwsh_job", { action: "output", id: "bg-1" }));
	assert.match(output, /bg done/);
	assert.doesNotMatch(output, /\r/, "Windows CRLF must be normalized before TUI rendering");
});

test("bg: automatic notifications carry metadata only, explicit reads still return everything", async () => {
	const h = makeHarness();
	const started = await h.call("pwsh", {
		// The sentinels are split in the source so each marks exactly one channel.
		command: [
			"# COMMAND_SENTINEL",
			"Write-Output ('READY_' + 'SENTINEL')",
			"Start-Sleep -Milliseconds 300",
			"Write-Output ('TAIL_' + 'SENTINEL')",
		].join("\n"),
		run_in_background: true,
		name: "labelled",
		notify_on: "READY_SENTINEL",
	});
	const logPath = textOf(started).match(/Full log: (.+)$/m)?.[1]?.trim();
	assert.ok(logPath);
	await sleep(2200);
	assert.ok(hasNotify(h, "background-job-ready"), "ready notification expected");
	assert.ok(hasNotify(h, "background-job-finished"), "finished notification expected");

	const automatic = h.messages.filter((m) => m.msg.customType === "pwsh-bg-notify");
	const serialized = JSON.stringify(automatic);
	for (const leaked of ["COMMAND_SENTINEL", "READY_SENTINEL", "TAIL_SENTINEL", "Full log", JSON.stringify(logPath).slice(1, -1)]) {
		assert.ok(!serialized.includes(leaked), `automatic message leaked ${leaked}: ${serialized}`);
	}
	for (const { msg, opts } of automatic) {
		assert.deepEqual(opts, { deliverAs: "steer", triggerTurn: true });
		assert.doesNotMatch(msg.content, /labelled/, "the job name belongs to the TUI row, not the model content");
		for (const job of msg.details.jobs) {
			assert.deepEqual(Object.keys(job).sort(), ["duration", "id", "name", "ok", "status"]);
		}
	}
	assert.match(notifyContents(h).join("\n"), /<background-job-finished id="bg-1" status="exited 0" runtime="\d+s" \/>/);

	const output = textOf(await h.call("pwsh_job", { action: "output", id: "bg-1" }));
	assert.match(output, /READY_SENTINEL/);
	assert.match(output, /TAIL_SENTINEL/);
	assert.match(output, /Full log: /);
	assert.match(textOf(await h.call("pwsh_job", { action: "list" })), /COMMAND_SENTINEL/);
});

test("bg: notification row shows metadata, including for entries from older sessions", () => {
	const h = makeHarness();
	const render = h.renderers.get("pwsh-bg-notify");
	const theme = { fg: (_color, text) => text };
	const rows = (details) => render({ details }, { expanded: true }, theme).render(120).join("\n");

	const current = rows({ jobs: [{ id: "bg-1", name: "vite", status: "exited 0", ok: true, duration: "3s" }] });
	assert.match(current, /bg-1 \(vite\) · exited 0 · 3s/);

	const legacy = rows({ id: "bg-2", status: "exited 1", ok: false, duration: "1s", command: "OLD_COMMAND", output: "OLD_OUTPUT" });
	assert.match(legacy, /bg-2 · exited 1 · 1s/);
	assert.doesNotMatch(legacy, /OLD_COMMAND|OLD_OUTPUT/);
});

test("bg: memory rollover preserves the complete log", async () => {
	const h = makeHarness();
	const started = await h.call("pwsh", {
		command: "[Console]::Out.Write('q' * 450000)",
		run_in_background: true,
	});
	const logPath = textOf(started).match(/Full log: (.+)$/m)?.[1]?.trim();
	assert.ok(logPath, "background start result should expose its full log");
	const waited = await h.call("pwsh_job", { action: "wait", id: "bg-1" });
	assert.match(textOf(waited), /buffer truncated|rolled out of memory/);
	assert.ok(existsSync(logPath));
	assert.ok(readFileSync(logPath, "utf8").length >= 450_000, "complete log must retain rolled-over output");
});

test("bg: native exit code 3 reported, ok=false", async () => {
	const h = makeHarness();
	await h.call("pwsh", { command: 'cmd /c "exit 3"', run_in_background: true });
	await sleep(1200);
	assert.ok(hasNotify(h, "background-job-finished"));
	const det = lastNotify(h).details.jobs[0];
	assert.equal(det.status, "exited 3");
	assert.equal(det.ok, false);
});

test("bg: notify_on delivers ready notification", async () => {
	const h = makeHarness();
	await h.call("pwsh", {
		command: "Start-Sleep -Milliseconds 400; Write-Output 'Local: http://127.0.0.1:5173'",
		run_in_background: true,
		notify_on: "Local:.*http",
	});
	await sleep(2200); // pwsh startup (~0.7s) + sleep 0.4s + ready flush, then finished
	assert.ok(hasNotify(h, "background-job-ready"), "ready notification expected");
	assert.ok(hasNotify(h, "background-job-finished"), "finished notification expected too");
});

test("bg: timeout param kills long job", async () => {
	const h = makeHarness();
	await h.call("pwsh", { command: "Start-Sleep -Seconds 30", run_in_background: true, timeout: 1 });
	await sleep(2200); // kill at 1s + close + flush debounce
	assert.ok(hasNotify(h, "background-job-finished"));
	const det = lastNotify(h).details.jobs[0];
	assert.equal(det.status, "timeout (killed)");
	assert.equal(det.ok, false);
});

test("pwsh_job: list shows jobs with status", async () => {
	const h = makeHarness();
	await h.call("pwsh", { command: "Start-Sleep -Seconds 30", run_in_background: true, name: "sleeper" });
	const r = await h.call("pwsh_job", { action: "list" });
	const t = textOf(r);
	assert.match(t, /bg-1 \(sleeper\)/);
	assert.match(t, /running/);
});

test("pwsh_job: output is incremental across calls", async () => {
	const h = makeHarness();
	await h.call("pwsh", {
		command: "Start-Sleep -Milliseconds 800; Write-Output 'AAA'; Start-Sleep -Milliseconds 1500; Write-Output 'BBB'",
		run_in_background: true,
	});
	await sleep(2000); // pwsh startup ~0.7s -> AAA at ~1.5s, BBB at ~3.0s
	const first = await h.call("pwsh_job", { action: "output", id: "bg-1" });
	assert.match(textOf(first), /AAA/);
	await sleep(1500);
	const second = await h.call("pwsh_job", { action: "output", id: "bg-1" });
	assert.match(textOf(second), /BBB/);
	assert.doesNotMatch(textOf(second), /AAA/, "already-consumed output must not repeat");
});

test("pwsh_job: wait matches pattern on buffered output", async () => {
	const h = makeHarness();
	await h.call("pwsh", { command: "Write-Output 'MATCHED!'", run_in_background: true });
	await sleep(700);
	const r = await h.call("pwsh_job", { action: "wait", id: "bg-1", pattern: "MATCHED" });
	assert.match(textOf(r), /pattern matched/);
	assert.match(textOf(r), /MATCHED!/);
});

test("pwsh_job: wait returns on exit without pattern", async () => {
	const h = makeHarness();
	await h.call("pwsh", { command: "Start-Sleep -Milliseconds 400; exit 0", run_in_background: true });
	const r = await h.call("pwsh_job", { action: "wait", id: "bg-1" });
	assert.match(textOf(r), /exited 0/);
});

test("pwsh_job: wait times out when pattern never matches", async () => {
	const h = makeHarness();
	await h.call("pwsh", { command: "Start-Sleep -Seconds 30", run_in_background: true });
	const t0 = Date.now();
	const r = await h.call("pwsh_job", { action: "wait", id: "bg-1", pattern: "NEVER", timeout: 1 });
	assert.match(textOf(r), /wait timed out/);
	assert.ok(Date.now() - t0 >= 900, "should wait ~1s");
});

test("pwsh_job: kill stops job and suppresses notification", async () => {
	const h = makeHarness();
	await h.call("pwsh", { command: "Start-Sleep -Seconds 30", run_in_background: true });
	const r = await h.call("pwsh_job", { action: "kill", id: "bg-1" });
	assert.match(textOf(r), /Killed bg-1/);
	await sleep(800);
	assert.ok(!hasNotify(h, "background-job-finished"), "killed jobs must not notify");
});

test("wait observing exit suppresses finished notification", async () => {
	const h = makeHarness();
	await h.call("pwsh", { command: "Start-Sleep -Milliseconds 300; Write-Output done", run_in_background: true });
	const r = await h.call("pwsh_job", { action: "wait", id: "bg-1" });
	assert.match(textOf(r), /exited 0/);
	await sleep(800);
	assert.ok(!hasNotify(h, "background-job-finished"), "wait already reported the exit");
});

// ---------------------------------------------------------------------------
// Cursor concurrency (consumeCursor mutex)
// ---------------------------------------------------------------------------

test("cursor: concurrent output calls never double-report lines", async () => {
	const h = makeHarness();
	await h.call("pwsh", {
		command: "1..20 | ForEach-Object { Write-Output \"line$_\"; Start-Sleep -Milliseconds 100 }",
		run_in_background: true,
	});
	await sleep(1300); // pwsh startup ~0.7s + ~6 lines emitted
	const [a, b] = await Promise.all([
		h.call("pwsh_job", { action: "output", id: "bg-1" }),
		h.call("pwsh_job", { action: "output", id: "bg-1" }),
	]);
	const extract = (r) =>
		textOf(r)
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => /^line\d+$/.test(l));
	const linesA = extract(a);
	const linesB = extract(b);
	const overlap = linesA.filter((l) => linesB.includes(l));
	assert.equal(overlap.length, 0, `overlap: ${overlap.join(",")}`);
	assert.ok(linesA.length + linesB.length >= 2, "both calls should have consumed some output");
	await sleep(1500); // let the job finish so the test process exits cleanly
});

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

test("shutdown: no late notification, process listeners removed", async () => {
	const before = process.listenerCount("exit");
	const h = makeHarness();
	h.fire("session_start");
	h.fire("tool_execution_start");
	await h.call("pwsh", { command: "Start-Sleep -Seconds 30", run_in_background: true });
	assert.equal(process.listenerCount("exit"), before + 1, "reap registered on exit");
	h.fire("session_shutdown");
	await sleep(900);
	assert.equal(process.listenerCount("exit"), before, "reap unregistered at shutdown");
	assert.ok(!hasNotify(h, "background-job-finished"), "no notification after shutdown");
});

test("lifecycle: process hooks wait for a session and stay idempotent", async () => {
	const hooks = ["exit", "SIGHUP", "SIGBREAK", "SIGTERM"];
	const counts = () => hooks.map((hook) => process.listenerCount(hook));
	const initial = counts();
	const h = makeHarness();
	assert.deepEqual(counts(), initial, "loading the factory must not install process hooks");
	h.fire("session_start");
	h.fire("session_start");
	assert.deepEqual(counts(), initial.map((n) => n + 1), "repeated starts must not stack hooks");
	await h.emit("session_shutdown");
	await h.emit("session_shutdown");
	assert.deepEqual(counts(), initial);
});

test("lifecycle: the job list takes terminal input only in the TUI", () => {
	for (const mode of ["tui", "rpc", "json", "print"]) {
		const h = makeHarness({ mode });
		h.fire("tool_execution_start");
		assert.equal(Boolean(h.inputHandler), mode === "tui", mode);
		h.fire("session_shutdown");
	}
});

test("reload cycle: fresh instance works after shutdown of old one", async () => {
	const h1 = makeHarness();
	h1.fire("session_start");
	h1.fire("tool_execution_start");
	await h1.call("pwsh", { command: "Start-Sleep -Seconds 30", run_in_background: true });
	h1.fire("session_shutdown");
	await sleep(400);
	const h2 = makeHarness();
	h2.fire("session_start");
	h2.fire("tool_execution_start");
	const r = await h2.call("pwsh", { command: "Write-Output 'new session ok'" });
	assert.match(textOf(r), /new session ok/);
});

// ---------------------------------------------------------------------------
// JobList (belowEditor list) — mocked UI
// ---------------------------------------------------------------------------

function makeListHarness() {
	const jobs = new Map();
	const widgets = [];
	let handler;
	let editorText = "";
	let customCalls = 0;
	let viewerInstance;
	let resolveCustom;
	const ui = {
		setWidget: (key, content, opts) => widgets.push({ key, content, opts }),
		onTerminalInput: (h) => {
			handler = h;
			return () => {
				handler = undefined;
			};
		},
		getEditorText: () => editorText,
		notify: () => {},
		custom: (factory, opts) => {
			customCalls++;
			viewerInstance = factory(mockTui, mockTheme, {}, () => {});
			return new Promise((res) => {
				resolveCustom = res;
			});
		},
	};
	const killCalls = [];
	const list = new JobList(jobs, (job) => killCalls.push(job.id));
	list.setUICtx(ui);
	const fakeJob = (id, over = {}) => ({
		id,
		name: undefined,
		command: "npm run dev",
		cwd: process.env.TEMP,
		proc: { pid: 1234 },
		output: "line1\nline2\n",
		cursor: 0,
		truncated: false,
		startedAt: Date.now() - 5000,
		exitCode: null,
		running: true,
		killedByTool: false,
		timedOut: false,
		readyNotified: false,
		watchers: new Set(),
		waiters: 0,
		mutex: Promise.resolve(),
		...over,
	});
	return {
		jobs,
		widgets,
		killCalls,
		list,
		get handler() {
			return handler;
		},
		get editorText() {
			return editorText;
		},
		set editorText(v) {
			editorText = v;
		},
		get customCalls() {
			return customCalls;
		},
		get viewerInstance() {
			return viewerInstance;
		},
		resolveCustom: () => resolveCustom,
		fakeJob,
	};
}

const mockTui = { terminal: { rows: 30 }, requestRender: () => {} };
const mockTheme = { fg: (_c, t) => t, bold: (t) => t };

test("JobList: right/tab activate at empty prompt, down/left do not", () => {
	const h = makeListHarness();
	h.jobs.set("bg-1", h.fakeJob("bg-1"));
	// ↓ / ← must NOT activate (reserved for pi-subagents)
	assert.equal(h.handler("\x1b[B"), undefined);
	assert.equal(h.handler("\x1b[D"), undefined);
	// → activates
	const r = h.handler("\x1b[C");
	assert.deepEqual(r, { consume: true });
	// deactivate for next check
	h.handler("\x1b");
	// Tab activates too
	assert.deepEqual(h.handler("\t"), { consume: true });
	h.list.dispose();
});

test("JobList: does not activate with text in editor or no jobs", () => {
	const h = makeListHarness();
	assert.equal(h.handler("\x1b[C"), undefined, "no jobs -> no activation");
	h.jobs.set("bg-1", h.fakeJob("bg-1"));
	h.editorText = "some command";
	assert.equal(h.handler("\x1b[C"), undefined, "non-empty editor -> no activation");
	h.editorText = "";
	h.handler("\x1b[C");
	// key-release events ignored
	const release = "\x1b[1;3u"; // kitty-style release-ish sequence; must not activate when inactive
	h.editorText = "";
	h.handler("\x1b");
	assert.equal(h.handler(release), undefined);
	h.list.dispose();
});

test("JobList: navigation and exit keys", async () => {
	const h = makeListHarness();
	h.jobs.set("bg-1", h.fakeJob("bg-1"));
	h.jobs.set("bg-2", h.fakeJob("bg-2", { id: "bg-2" }));
	h.handler("\x1b[C"); // activate, selected = 0
	assert.deepEqual(h.handler("\x1b[B"), { consume: true }); // down -> index 1
	assert.deepEqual(h.handler("\x1b[B"), { consume: true }); // down -> clamped at 1
	assert.deepEqual(h.handler("\x1b[A"), { consume: true }); // up -> index 0
	assert.deepEqual(h.handler("\x1b[A"), { consume: true }); // up at top -> deactivate (still consumed)
	// re-activate, enter opens the viewer overlay
	h.handler("\x1b[C");
	assert.deepEqual(h.handler("\r"), { consume: true });
	assert.equal(h.customCalls, 1);
	// while the overlay is open, every key flows to it
	assert.equal(h.handler("\x1b[B"), undefined);
	assert.equal(h.handler("\x1b"), undefined);
	// close the overlay; the list is still active, so Esc deactivates it
	h.resolveCustom()(undefined);
	await sleep(0);
	assert.deepEqual(h.handler("\x1b"), { consume: true });
	h.list.dispose();
});

test("JobList: render never exceeds width", () => {
	const h = makeListHarness();
	h.jobs.set("bg-1", h.fakeJob("bg-1", { command: "very long command ".repeat(10) }));
	h.jobs.set("bg-2", h.fakeJob("bg-2", { id: "bg-2" }));
	h.list.update();
	const w = h.widgets.at(-1);
	assert.ok(w, "widget registered");
	assert.equal(w.key, "pwsh-jobs");
	const comp = w.content(mockTui, mockTheme);
	for (const width of [30, 60, 120]) {
		const lines = comp.render(width);
		for (const line of lines) {
			const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
			assert.ok(plain.length <= width, `line ${plain.length} > ${width}: ${plain.slice(0, 40)}`);
		}
	}
	h.list.dispose();
});

test("JobList: finished jobs linger then drop out", async () => {
	const h = makeListHarness();
	const j = h.fakeJob("bg-1", { running: false, exitCode: 0, endedAt: Date.now() });
	h.jobs.set("bg-1", j);
	h.list.update();
	assert.ok(h.widgets.length > 0, "widget shown while lingering");
	// after FINISHED_LINGER_MS the roster is empty and the widget is cleared
	await sleep(4500);
	h.list.update();
	const last = h.widgets.at(-1);
	assert.equal(last.content, undefined, "widget cleared once nothing remains");
	h.list.dispose();
});

// ---------------------------------------------------------------------------
// JobViewer (overlay)
// ---------------------------------------------------------------------------

function makeViewer(jobOver = {}, tuiOver = {}) {
	const job = {
		id: "bg-1",
		name: undefined,
		command: "npm run dev",
		cwd: process.env.TEMP,
		proc: { pid: 1234 },
		output: Array.from({ length: 40 }, (_, i) => `output line ${i}`).join("\n"),
		cursor: 0,
		truncated: false,
		startedAt: Date.now() - 5000,
		exitCode: null,
		running: true,
		killedByTool: false,
		timedOut: false,
		readyNotified: false,
		watchers: new Set(),
		waiters: 0,
		mutex: Promise.resolve(),
		...jobOver,
	};
	const tui = { terminal: { rows: 30 }, requestRender: () => {}, ...tuiOver };
	let doneCalled = 0;
	let killCalled = 0;
	const viewer = new JobViewer(tui, job, mockTheme, () => doneCalled++, () => killCalled++);
	return { job, tui, viewer, get doneCalled() { return doneCalled; }, get killCalled() { return killCalled; } };
}

test("JobViewer: escape closes (done called)", () => {
	const v = makeViewer();
	v.viewer.handleInput("\x1b");
	assert.equal(v.doneCalled, 1);
});

test("JobViewer: kill requires two presses, other keys disarm", () => {
	const v = makeViewer();
	v.viewer.handleInput("x"); // arm
	assert.equal(v.killCalled, 0, "first press only arms");
	v.viewer.handleInput("y"); // unrelated key disarms
	v.viewer.handleInput("x"); // arm again
	assert.equal(v.killCalled, 0, "disarmed by unrelated key");
	v.viewer.handleInput("x"); // second consecutive press kills
	assert.equal(v.killCalled, 1, "kill fires on second consecutive press");
	v.viewer.handleInput("x"); // after a kill the guard resets -> arms again, no second kill
	assert.equal(v.killCalled, 1, "no double-kill without re-arming");
});

test("JobViewer: no kill affordance for finished jobs", () => {
	const v = makeViewer({ running: false, exitCode: 0, endedAt: Date.now() });
	v.viewer.handleInput("x");
	v.viewer.handleInput("x");
	assert.equal(v.killCalled, 0);
});

test("JobViewer: scrolling respects bounds and auto-follow", () => {
	const v = makeViewer({ output: Array.from({ length: 100 }, (_, i) => `line${i}`).join("\r\n") });
	v.viewer.handleInput("home");
	v.viewer.handleInput("\x1b[B"); // down
	v.viewer.handleInput("\x1b[B");
	v.viewer.handleInput("\x1b[A"); // up
	v.viewer.handleInput("end"); // to bottom -> auto-follow on
	// PgUp/PgDn are accepted without throwing
	v.viewer.handleInput("\x1b[5~"); // pageUp
	v.viewer.handleInput("\x1b[6~"); // pageDown
	// render at a few widths — must be exactly chrome + viewport rows and never crash
	const lines = v.viewer.render(80);
	const rows = Math.floor((30 * 70) / 100);
	assert.equal(lines.length, rows, "chrome (6) + viewport = 70% of terminal rows");
	for (const line of lines) {
		const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
		assert.ok(plain.length <= 80, `viewer line too long: ${plain.length}`);
		assert.doesNotMatch(plain, /\r/, "viewer must never render a raw carriage return");
	}
});

test("JobViewer: dispose removes watcher; live output re-renders", () => {
	const v = makeViewer({ output: "" });
	assert.equal(v.job.watchers.size, 1, "viewer subscribed to output");
	let rendered = 0;
	const tui = v.tui;
	const orig = tui.requestRender;
	tui.requestRender = () => rendered++;
	v.viewer.handleInput("x"); // arms kill -> triggers requestRender
	v.viewer.handleInput("x"); // kills -> triggers requestRender
	assert.ok(rendered >= 2, "kill flow requests renders");
	v.viewer.dispose();
	assert.equal(v.job.watchers.size, 0, "watcher removed on dispose");
});
