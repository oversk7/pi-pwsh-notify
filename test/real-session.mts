/**
 * End-to-end tests against a real Pi AgentSession: the extension goes through
 * Pi's own loader and real pwsh.exe processes run, while a scripted provider
 * stands in for the model and records every context it receives.
 *
 * Hosts without these SDK entry points skip this file; run-tests.mts still
 * covers them through a mocked ExtensionAPI.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const EXTENSION = fileURLToPath(new URL("../src/index.ts", import.meta.url));

const host = await import("@earendil-works/pi-coding-agent");
const ai = await import("@earendil-works/pi-ai/compat").catch(() => undefined);
const skip = host.ModelRuntime && ai?.registerFauxProvider ? false : "this Pi host has no scripted-provider SDK";

async function startSession(t) {
	const dir = mkdtempSync(join(tmpdir(), "pi-pwsh-notify-session-"));
	const faux = ai.registerFauxProvider();
	const model = faux.getModel();
	const settingsManager = host.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const modelRuntime = await host.ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	modelRuntime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models,
	});
	const resourceLoader = new host.DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [EXTENSION],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const { session } = await host.createAgentSession({
		cwd: dir,
		agentDir: dir,
		model,
		modelRuntime,
		resourceLoader,
		sessionManager: host.SessionManager.inMemory(dir),
		settingsManager,
	});
	await session.bindExtensions({});
	t.after(async () => {
		await session.abort();
		await session.extensionRunner?.emit({ type: "session_shutdown" });
		session.dispose();
		faux.unregister();
		rmSync(dir, { recursive: true, force: true });
	});

	// Every scripted reply records the context the model would have received.
	const contexts: string[] = [];
	const reply = (message) => (context) => {
		contexts.push(JSON.stringify(context.messages));
		return message;
	};
	const say = (text: string) => reply(ai.fauxAssistantMessage(text));
	const call = (tool: string, args: Record<string, unknown>) =>
		reply(ai.fauxAssistantMessage([ai.fauxToolCall(tool, args)], { stopReason: "toolUse" }));
	return { session, faux, contexts, say, call };
}

async function waitUntil(condition: () => boolean, label: string, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
		await sleep(25);
	}
}

const toolResultText = (session, tool: string) =>
	session.messages
		.filter((message) => message.role === "toolResult" && message.toolName === tool)
		.flatMap((message) => message.content)
		.map((part) => part.text ?? "")
		.join("\n");

test("real session: pwsh replaces the built-in shell tools", { skip }, async (t) => {
	const { session } = await startSession(t);
	const active = session.getActiveToolNames();
	assert.ok(active.includes("pwsh"), active.join(","));
	assert.ok(active.includes("pwsh_job"), active.join(","));
	assert.ok(!active.includes("bash"), active.join(","));
});

test("real session: a finished job wakes an idle agent with metadata only", { skip }, async (t) => {
	const { session, faux, contexts, say, call } = await startSession(t);
	// The sentinel is split in the source so only the job's output contains it whole.
	const command = "Start-Sleep -Milliseconds 1200; Write-Output ('OUTPUT_' + 'SENTINEL')";
	faux.setResponses([
		call("pwsh", { command, run_in_background: true }),
		say("started"),
		call("pwsh_job", { action: "output", id: "bg-1" }),
		say("done"),
	]);
	await session.prompt("start the job");
	assert.equal(contexts.length, 2, "the first run ends before the job does");

	await waitUntil(() => contexts.length >= 4, "the notification to start a run");
	await session.waitForIdle();
	const woken = contexts[2];
	assert.match(woken, /background-job-finished id=\\"bg-1\\" status=\\"exited 0\\"/);
	assert.ok(!woken.includes("OUTPUT_SENTINEL"), "output entered the model context without being asked for");

	const stored = session.messages.filter((message) => message.customType === "pwsh-bg-notify");
	assert.equal(stored.length, 1);
	assert.ok(!JSON.stringify(stored).includes("OUTPUT_SENTINEL"), "output was stored in the notification entry");

	assert.match(toolResultText(session, "pwsh_job"), /OUTPUT_SENTINEL/);
});

test("real session: a job finishing during a run steers into that run", { skip }, async (t) => {
	const { session, faux, contexts, say, call } = await startSession(t);
	faux.setResponses([
		call("pwsh", { command: "Write-Output quick", run_in_background: true }),
		call("pwsh", { command: "Start-Sleep -Seconds 3" }),
		say("done"),
	]);
	await session.prompt("work");
	await session.waitForIdle();
	assert.equal(contexts.length, 3, "steering must not start a competing run");
	assert.match(contexts[2], /background-job-finished id=\\"bg-1\\"/);
});
