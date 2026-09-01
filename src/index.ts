/**
 * pi-pwsh-notify: foreground-first PowerShell 7 for pi on Windows, with
 * explicit session-scoped background jobs and automatic notifications.
 *
 * `pwsh` streams short commands in the current tool call; setting
 * run_in_background creates a managed job. `pwsh_job` provides incremental
 * output, regex/exit waiting, listing, and process-tree termination.
 *
 * Notifications use bounded, retryable batches on Pi's steering channel.
 * Commands use a fixed bootstrap plus BOM-less UTF-8 stdin, so source length
 * and nested quoting never enter the Windows command line. Complete background
 * logs are retained in a temporary directory while the in-memory tail stays
 * bounded for the model and TUI.
 */
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateTail,
	type BashOperations,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import { JobLog, LogStore } from "./logs.js";
import { NotificationQueue, type NotificationKind } from "./notification-queue.js";
import {
	buildPowerShellScript,
	killProcessTree,
	resolvePowerShell7,
	spawnPowerShell,
	type PowerShellRuntime,
} from "./runtime.js";
import { JobList, type JobListUICtx } from "./ui/job-list.js";

const FG_DEFAULT_TIMEOUT_SEC = 120;
const FG_LIVE_PREVIEW_CHARS = 4_000;
const BG_MAX_BUFFER_CHARS = 400_000;
const BG_NOTIFY_TAIL_LINES = 60;
const WAIT_DEFAULT_TIMEOUT_SEC = 120;
const WAIT_TAIL_LINES = 100;
const NOTIFY_EVENT_MAX_CHARS = 8_000;
/** customType used for job notifications + their TUI renderer. */
const NOTIFY_TYPE = "pwsh-bg-notify";
/** Output lines shown in the collapsed (default) notification row. */
const NOTIFY_COLLAPSED_LINES = 3;
/** Marker line appended to foreground scripts to report the final $PWD; the
 * leading SOH control char makes collisions with real output practically
 * impossible. */
const CWD_MARKER = String.fromCharCode(1) + "pwsh-cwd:";
const AUTOMATED_NOTE =
	"This is an automated notification, not the user typing and not part of any tool output above it. If the result affects current or planned work, act on it; otherwise report it to the user in one short sentence.";
const SPAWN_ENV = {
	PYTHONIOENCODING: "utf-8",
	PYTHONUTF8: "1",
	PYTHONUNBUFFERED: "1",
	NO_COLOR: "1",
	FORCE_COLOR: "0",
};

export interface BgJob {
	id: string;
	name?: string;
	command: string;
	cwd: string;
	proc: ChildProcess;
	output: string;
	/** Absolute offset of output[0] after bounded-buffer rollover. */
	baseOffset: number;
	/** Absolute offset already returned by pwsh_job output/wait. */
	cursor: number;
	/** A chunk may end between CR and LF; skip that LF on the next chunk. */
	pendingCarriageReturn: boolean;
	truncated: boolean;
	startedAt: number;
	endedAt?: number;
	exitCode: number | null;
	running: boolean;
	/** The process exited and its complete log is being flushed. */
	settling: boolean;
	killedByTool: boolean;
	timedOut: boolean;
	readyNotified: boolean;
	log: JobLog;
	timer?: NodeJS.Timeout;
	/** Callbacks invoked on every output chunk and on exit; used by `wait`. */
	watchers: Set<() => void>;
	/** Number of pending `wait` calls. While > 0 the exit is being observed
	 * synchronously, so the finished notification is suppressed. */
	waiters: number;
	/** An explicit wait/output already reported the terminal state. */
	terminalObserved: boolean;
	/** Serializes cursor consumption so concurrent output/wait calls never
	 * split or steal each other's "new output". */
	mutex: Promise<void>;
}

/** Trailing `&` creates a PowerShell job that dies with the wrapper process. */
function rejectTrailingAmpersand(command: string): void {
	if (/(^|[^&])&\s*$/.test(command)) {
		throw new Error(
			"Trailing '&' starts a PowerShell job that dies as soon as this shell process exits. Use run_in_background: true instead.",
		);
	}
}

function fmtDuration(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return `${m}m${s % 60}s`;
}

function tailLines(text: string, n: number): string {
	const lines = text.split("\n");
	return lines.length <= n ? text : lines.slice(-n).join("\n");
}

function tailChars(text: string, n: number): string {
	return text.length <= n ? text : text.slice(text.length - n);
}

function boundedToolTail(text: string, maxLines: number): string {
	return truncateTail(text, { maxLines, maxBytes: DEFAULT_MAX_BYTES }).content;
}

function samePath(left: string, right: string): boolean {
	const a = resolvePath(left);
	const b = resolvePath(right);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function statusOf(job: BgJob): string {
	if (job.running) return "running";
	if (job.timedOut) return "timeout (killed)";
	if (job.killedByTool) return "killed";
	return `exited ${job.exitCode}`;
}

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

/** Atomically read-and-advance a job's absolute output cursor. */
function consumeCursor(job: BgJob): Promise<{ text: string; missed: boolean }> {
	const next = job.mutex.then(() => {
		const missed = job.cursor < job.baseOffset;
		const start = Math.max(job.cursor, job.baseOffset);
		const text = job.output.slice(start - job.baseOffset);
		job.cursor = job.baseOffset + job.output.length;
		return { text, missed };
	});
	job.mutex = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

function ellipsize(text: string, n: number): string {
	return text.length <= n ? text : `${text.slice(0, n - 1)}…`;
}

/** Extract the full line containing an absolute offset into `text`. */
function lineAt(text: string, index: number): string {
	const start = text.lastIndexOf("\n", index) + 1;
	const end = text.indexOf("\n", index);
	return text.slice(start, end === -1 ? undefined : end).trim();
}

/** Structured payload for one job's notification row. */
interface NotifyDetails {
	id: string;
	name?: string;
	status: string;
	ok: boolean;
	duration: string;
	command: string;
	output: string;
}

/** Renderer payload: one message/entry can carry several batched jobs. */
interface NotifyBatch {
	jobs: NotifyDetails[];
}

export default function pwshNotifyExtension(pi: ExtensionAPI) {
	let runtime: PowerShellRuntime | undefined;
	let runtimeError: string | undefined;
	let runtimeWarningShown = false;
	/** Persisted working directory: cd survives across pwsh calls. */
	let currentCwd: string | undefined;
	const jobs = new Map<string, BgJob>();
	const logs = new LogStore();
	let jobCounter = 0;
	// Claude Code-style job list + viewer: →/Tab at an empty prompt enters the
	// list, Enter opens a job's live output overlay, x twice kills it. (↓/← are
	// left to pi-subagents' fleet view so both lists can coexist.)
	const jobList = new JobList(jobs, (job) => {
		if (!job.proc.pid) return;
		try {
			killProcessTree(job.proc.pid);
			job.killedByTool = true;
		} catch (error) {
			uiCtx?.ui.notify(`Failed to kill ${job.id}: ${String(error)}`, "error");
		}
	});
	// Foreground pwsh calls serialize here (see the foreground branch below).
	let foregroundChain: Promise<void> = Promise.resolve();

	function detectRuntime(): PowerShellRuntime | undefined {
		try {
			runtime = resolvePowerShell7();
			runtimeError = undefined;
			return runtime;
		} catch (error) {
			runtime = undefined;
			runtimeError = error instanceof Error ? error.message : String(error);
			return undefined;
		}
	}

	function requireRuntime(): PowerShellRuntime {
		const detected = runtime ?? detectRuntime();
		if (!detected) throw new Error(runtimeError ?? "PowerShell 7 is unavailable");
		return detected;
	}

	function buildToolEnv(ctx: ExtensionContext): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = { ...process.env, ...SPAWN_ENV };
		const set = (name: string, value: string | undefined) => {
			if (value) env[name] = value;
			else delete env[name];
		};
		try {
			set("PI_SESSION_ID", ctx.sessionManager.getSessionId());
			set("PI_SESSION_FILE", ctx.sessionManager.getSessionFile());
		} catch {
			set("PI_SESSION_ID", undefined);
			set("PI_SESSION_FILE", undefined);
		}
		set("PI_PROVIDER", ctx.model?.provider);
		set("PI_MODEL", ctx.model?.id);
		set("PI_REASONING_LEVEL", ctx.thinkingLevel);
		return env;
	}

	function createUserPowerShellOperations(detected: PowerShellRuntime): BashOperations {
		return {
			exec(command, cwd, options) {
				if (currentCwd && !existsSync(currentCwd)) currentCwd = undefined;
				const proc = spawnPowerShell(detected.executable, buildPowerShellScript(command), {
					cwd: currentCwd ?? cwd,
					env: { ...process.env, ...SPAWN_ENV, ...options.env },
				});
				return new Promise<{ exitCode: number | null }>((resolve, reject) => {
					let settled = false;
					let timer: NodeJS.Timeout | undefined;
					let cleanupError: unknown;
					const stop = () => {
						if (!proc.pid) return;
						try {
							killProcessTree(proc.pid);
						} catch (error) {
							cleanupError = error;
						}
					};
					const onAbort = () => stop();
					if (options.timeout && options.timeout > 0) {
						timer = setTimeout(stop, options.timeout);
						timer.unref?.();
					}
					options.signal?.addEventListener("abort", onAbort, { once: true });
					proc.stdout?.on("data", options.onData);
					proc.stderr?.on("data", options.onData);
					const cleanup = () => {
						if (timer) clearTimeout(timer);
						options.signal?.removeEventListener("abort", onAbort);
					};
					proc.on("error", (error) => {
						if (settled) return;
						settled = true;
						cleanup();
						reject(error);
					});
					proc.on("close", (exitCode) => {
						if (settled) return;
						settled = true;
						cleanup();
						if (cleanupError) reject(cleanupError);
						else resolve({ exitCode });
					});
				});
			},
		};
	}

	// ------------------------------------------------------------------
	// Footer status: "1 bg job running" while background jobs are alive,
	// like Claude Code's "1 shell running". Job exits happen outside any
	// event handler, so the most recent ExtensionContext is captured (from
	// session_start and pwsh calls) and reused for setStatus.
	// ------------------------------------------------------------------
	let uiCtx: Pick<ExtensionContext, "hasUI" | "ui"> | undefined;
	/** Set on session teardown; async job exits after that must not notify. */
	let shutdown = false;

	function updateRunningStatus(): void {
		jobList.update();
		if (!uiCtx?.hasUI) return;
		let n = 0;
		for (const j of jobs.values()) if (j.running) n++;
		try {
			uiCtx.ui.setStatus("pwsh-bg", n === 0 ? undefined : `${n} bg job${n === 1 ? "" : "s"} running`);
		} catch {}
	}
	pi.on("session_start", (_event, ctx) => {
		uiCtx = ctx;
		logs.pruneOldLogs();
		detectRuntime();
		if (!runtime && ctx.hasUI && !runtimeWarningShown) {
			runtimeWarningShown = true;
			ctx.ui.notify(`${runtimeError} Built-in bash remains available.`, "warning");
		}
		updateRunningStatus();
	});
	// Full UI context (widgets, terminal input, overlays) is only available
	// during tool execution; the job list registers its widget + key handler here.
	pi.on("tool_execution_start", (_event, ctx) => {
		uiCtx = ctx;
		jobList.setUICtx(ctx.ui as unknown as JobListUICtx);
	});

	// ------------------------------------------------------------------
	// Notification queue: bounded batches, finite retry, and cancellation when
	// an explicit pwsh_job call observes the same state before delivery.
	// ------------------------------------------------------------------
	const notifications = new NotificationQueue<NotifyDetails>(
		(batch) => {
			pi.sendMessage<NotifyBatch>(
				{
					customType: NOTIFY_TYPE,
					content: [...batch.map((item) => item.content), AUTOMATED_NOTE].join("\n"),
					display: true,
					details: { jobs: batch.map((item) => item.details) },
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		},
		{
			onDrop: (error, count) => {
				const message = `Dropped ${count} background-job notification${count === 1 ? "" : "s"} after retries: ${String(error)}`;
				console.error(`[pi-pwsh-notify] ${message}`);
				try {
					uiCtx?.ui.notify(message, "error");
				} catch {}
			},
		},
	);

	function queueNotify(
		job: BgJob,
		kind: NotificationKind,
		headline: string,
		output: string,
		status: string,
		ok: boolean,
		dur: string,
	): void {
		const tag = kind === "ready" ? "background-job-ready" : "background-job-finished";
		const command = ellipsize(job.command, 1_000);
		const wrapperChars = headline.length + command.length + tag.length * 2 + 80;
		const maxOutput = Math.max(500, NOTIFY_EVENT_MAX_CHARS - wrapperChars);
		const boundedOutput = output.length <= maxOutput
			? output
			: `[notification output truncated; full log: ${job.log.path}]\n${tailChars(output, maxOutput)}`;
		const content = [`<${tag} id="${job.id}">`, headline, `Command: ${command}`, boundedOutput, `</${tag}>`].join("\n");
		notifications.enqueue({
			jobId: job.id,
			kind,
			content,
			details: { id: job.id, name: job.name, status, ok, duration: dur, command, output: boundedOutput },
		});
	}

	// ------------------------------------------------------------------
	// Compact TUI rendering for job notifications. Without this the message
	// would be dumped verbatim into a `User`-looking block, visually
	// indistinguishable from something the human typed.
	// ------------------------------------------------------------------
	type ThemeArg = Parameters<Parameters<typeof pi.registerMessageRenderer>[1]>[2];

	function renderRows(jobs_: NotifyDetails[], expanded: boolean, theme: ThemeArg): Text {
		const lines: string[] = [];
		for (const d of jobs_) {
			const tone = d.ok ? "success" : "error";
			const label = d.name ? `${d.id} (${d.name})` : d.id;
			lines.push(
				[
					theme.fg(tone, "●"),
					theme.fg("toolTitle", "bg job"),
					theme.fg("accent", label),
					theme.fg("dim", "·"),
					theme.fg(tone, d.status),
					theme.fg("dim", `· ${d.duration}`),
				].join(" "),
				theme.fg("dim", `  ${ellipsize(d.command, 110)}`),
			);
			const out = d.output.replace(/\r\n?/g, "\n").trim();
			if (out) {
				const all = out.split("\n");
				const shown = expanded ? all : all.slice(-NOTIFY_COLLAPSED_LINES);
				if (!expanded && all.length > shown.length) {
					lines.push(theme.fg("dim", `  … ${all.length - shown.length} earlier lines`));
				}
				for (const line of shown) {
					lines.push(theme.fg("toolOutput", `  ${expanded ? line : ellipsize(line, 160)}`));
				}
			}
		}
		return new Text(lines.join("\n"), 0, 0);
	}

	/** Pre-0.4 sessions stored a single NotifyDetails instead of a batch. */
	function asBatch(d: unknown): NotifyDetails[] | undefined {
		if (!d || typeof d !== "object") return undefined;
		if (Array.isArray((d as NotifyBatch).jobs)) return (d as NotifyBatch).jobs;
		if (typeof (d as NotifyDetails).id === "string") return [d as NotifyDetails];
		return undefined;
	}

	pi.registerMessageRenderer<NotifyBatch>(NOTIFY_TYPE, (message, { expanded }, theme) => {
		const jobs_ = asBatch(message.details);
		return jobs_ ? renderRows(jobs_, expanded, theme) : undefined; // fall back to default rendering
	});

	// ------------------------------------------------------------------
	// Deactivate built-ins superseded by this extension. Some renderer
	// extensions (e.g. pi-claude-style-tools) re-register the default-hidden
	// built-ins to attach custom renderers, which re-activates them as a side
	// effect — so pruning must run on every session/agent start, not just once.
	// bash is removed only after a validated PowerShell 7 runtime is available.
	// If detection fails, our tools are deactivated and the built-in shell stays.
	// ------------------------------------------------------------------
	const prune = () => {
		const active = pi.getActiveTools();
		const hide = new Set<string>();
		if (runtime) {
			hide.add("bash");
			if (active.includes("ffgrep") || active.includes("fffind")) {
				hide.add("grep");
				hide.add("find");
			}
		} else {
			hide.add("pwsh");
			hide.add("pwsh_job");
		}
		if (active.some((tool) => hide.has(tool))) {
			pi.setActiveTools(active.filter((tool) => !hide.has(tool)));
		}
	};
	pi.on("session_start", prune);
	pi.on("agent_start", prune);

	// Reap surviving background jobs when pi exits, so no invisible orphan
	// dev servers are left behind. "exit" only fires on graceful shutdown;
	// closing the terminal window delivers SIGHUP (and ctrl+break SIGBREAK),
	// whose default action terminates Node before any exit handler runs —
	// Windows grants a few seconds of grace after console close, enough to
	// kill the process trees explicitly.
	const reap = () => {
		for (const job of jobs.values()) {
			if (job.running && job.proc.pid) {
				try {
					killProcessTree(job.proc.pid);
				} catch {}
			}
		}
	};
	// Signal handlers are the fallback for hard terminal closes (SIGHUP on
	// console close, ctrl+break SIGBREAK), where pi's graceful path may not
	// run. reap() is synchronous (taskkill), so it fits in the console-close
	// grace window; the deferred process.exit(0) gives pi's own shutdown
	// handlers a chance to run first instead of preempting them.
	const SIGNALS = ["SIGHUP", "SIGBREAK", "SIGTERM"] as const;
	const onSignal = () => {
		reap();
		setTimeout(() => process.exit(0), 500).unref?.();
	};
	process.on("exit", reap);
	for (const sig of SIGNALS) process.on(sig, onSignal);
	// Session teardown (quit, reload, /new, /resume, /fork): kill the jobs —
	// they belong to this session and a fresh extension instance cannot take
	// them over — and unregister everything registered above so repeated
	// reloads don't accumulate listeners, timers, or widgets.
	pi.on("session_shutdown", async () => {
		shutdown = true;
		reap();
		process.off("exit", reap);
		for (const sig of SIGNALS) process.off(sig, onSignal);
		jobList.dispose();
		notifications.dispose();
		uiCtx = undefined;
		const runningJobs = [...jobs.values()].filter((job) => job.running);
		await Promise.all(
			runningJobs.map(
				(job) =>
					new Promise<void>((resolve) => {
						let done = false;
						const finish = () => {
							if (done) return;
							done = true;
							clearTimeout(timer);
							job.proc.off("close", finish);
							resolve();
						};
						const timer = setTimeout(finish, 2_000);
						job.proc.once("close", finish);
						if (!job.running || job.settling) finish();
					}),
			),
		);
		await Promise.all([...jobs.values()].map((job) => job.log.close()));
		logs.release();
	});

	function notifyFinished(job: BgJob): void {
		const dur = fmtDuration((job.endedAt ?? Date.now()) - job.startedAt);
		const label = job.name ? `${job.id} (${job.name})` : job.id;
		const out = tailLines(job.output, BG_NOTIFY_TAIL_LINES).trim();
		const status = statusOf(job);
		queueNotify(
			job,
			"finished",
			`Job ${label} — status: ${status}, runtime ${dur}`,
			`--- output tail (last ${BG_NOTIFY_TAIL_LINES} lines) ---\n${out || "(no output)"}\nFull log: ${job.log.path}${job.log.error ? `\nLog error: ${job.log.error}` : ""}`,
			status,
			!job.timedOut && !job.killedByTool && job.exitCode === 0,
			dur,
		);
	}

	function notifyReady(job: BgJob, matchedLine: string): void {
		const dur = fmtDuration(Date.now() - job.startedAt);
		const label = job.name ? `${job.id} (${job.name})` : job.id;
		queueNotify(
			job,
			"ready",
			`Job ${label} is ready — output matched notify_on after ${dur}; the process keeps running.`,
			`Matched: ${matchedLine}`,
			"ready",
			true,
			dur,
		);
	}

	// Keep user-entered ! / !! commands on the same validated PowerShell 7
	// runtime. If detection failed, return nothing and let Pi use built-in bash.
	pi.on("user_bash", () => {
		const detected = runtime ?? detectRuntime();
		if (!detected) return;
		return { operations: createUserPowerShellOperations(detected) };
	});

	// ------------------------------------------------------------------
	// pwsh: foreground execution, or background with run_in_background
	// ------------------------------------------------------------------
	pi.registerTool({
		name: "pwsh",
		label: "pwsh",
		description:
			`Run a command in PowerShell 7 on Windows; returns combined stdout/stderr. cd persists between calls; variables and functions do not (fresh process per call — chain dependent steps in one command). Foreground calls are killed after ${FG_DEFAULT_TIMEOUT_SEC}s by default (timeout param). For anything long-running or never-ending (dev servers, watchers, builds, test suites) set run_in_background: true — returns a job id immediately, and a <background-job-finished> notification with exit code and output tail is delivered automatically when the process exits (attached to your next tool result while you work, or as a new message when you are idle); no polling. For servers that never exit, also pass notify_on (regex): the first output match delivers a <background-job-ready> notification, e.g. notify_on: "Local:.*http" for vite. To block until a job's output matches a pattern, use pwsh_job action "wait".`,
		promptSnippet: "Run PowerShell 7 command (the shell on this Windows machine)",
		promptGuidelines: [
			"The shell is PowerShell 7, not bash: use PowerShell syntax ($env:VAR, cmdlets, PowerShell quoting). && and || work. Windows and forward-slash paths both accepted.",
			"Never run interactive commands (Read-Host, pause, git rebase -i): the process is non-interactive and they will hang until timeout.",
			"After starting a background job, continue with other work or end your turn; ready/finished notifications arrive on their own. If you cannot proceed without the job's result, block on it with pwsh_job action \"wait\" (pattern/exit/timeout) instead of polling pwsh_job output.",
			"Never fabricate or predict a pending background job's result — notifications are injected by the system, never written by you. Report only what a notification, wait, or output check actually said.",
		],
		parameters: Type.Object({
			command: Type.String({ description: "PowerShell command line to run" }),
			run_in_background: Type.Optional(
				Type.Boolean({
					description: "Run as a background job: returns a job id immediately, auto-notifies on exit.",
				}),
			),
			timeout: Type.Optional(
				Type.Number({
					description: `Seconds before the process tree is killed. Default: ${FG_DEFAULT_TIMEOUT_SEC} foreground, unlimited background.`,
				}),
			),
			name: Type.Optional(Type.String({ description: "Short human-readable job name (background only)" })),
			notify_on: Type.Optional(
				Type.String({
					description:
						"Background only: regex tested against job output; the first match injects a one-time <background-job-ready> notification. Use for dev servers/watchers that never exit.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			uiCtx = ctx;
			const detected = requireRuntime();
			rejectTrailingAmpersand(params.command);

			// ---------- background ----------
			if (params.run_in_background) {
				if (currentCwd && !existsSync(currentCwd)) currentCwd = undefined;
				const cwd = currentCwd ?? ctx.cwd;
				let readyRegex: RegExp | undefined;
				if (params.notify_on) {
					try {
						readyRegex = new RegExp(params.notify_on, "m");
					} catch (err) {
						throw new Error(`Invalid notify_on regex: ${String(err)}`);
					}
				}
				const id = `bg-${++jobCounter}`;
				const log = logs.createJobLog(id);
				const proc = spawnPowerShell(detected.executable, buildPowerShellScript(params.command), {
					cwd,
					env: buildToolEnv(ctx),
				});
				const job: BgJob = {
					id,
					name: params.name,
					command: params.command,
					cwd,
					proc,
					output: "",
					baseOffset: 0,
					cursor: 0,
					pendingCarriageReturn: false,
					truncated: false,
					startedAt: Date.now(),
					exitCode: null,
					running: true,
					settling: false,
					killedByTool: false,
					timedOut: false,
					readyNotified: false,
					log,
					watchers: new Set(),
					waiters: 0,
					terminalObserved: false,
					mutex: Promise.resolve(),
				};
				const appendText = (decoded: string) => {
					let text = decoded;
					if (job.pendingCarriageReturn) {
						if (text.startsWith("\n")) text = text.slice(1);
						job.pendingCarriageReturn = false;
					}
					job.pendingCarriageReturn = text.endsWith("\r");
					text = text.replace(/\r\n?/g, "\n");
					if (!text) return;
					job.log.write(text);
					job.output += text;
					if (job.output.length > BG_MAX_BUFFER_CHARS) {
						const dropped = job.output.length - BG_MAX_BUFFER_CHARS;
						job.output = job.output.slice(dropped);
						job.baseOffset += dropped;
						job.truncated = true;
					}
					if (readyRegex && !job.readyNotified) {
						const match = readyRegex.exec(job.output);
						if (match) {
							job.readyNotified = true;
							notifyReady(job, lineAt(job.output, match.index));
						}
					}
					for (const watcher of [...job.watchers]) watcher();
				};
				const stdoutDecoder = new StringDecoder("utf8");
				const stderrDecoder = new StringDecoder("utf8");
				proc.stdout?.on("data", (chunk: Buffer) => appendText(stdoutDecoder.write(chunk)));
				proc.stderr?.on("data", (chunk: Buffer) => appendText(stderrDecoder.write(chunk)));
				proc.stdout?.on("end", () => appendText(stdoutDecoder.end()));
				proc.stderr?.on("end", () => appendText(stderrDecoder.end()));
				if (params.timeout && params.timeout > 0) {
					job.timer = setTimeout(() => {
						if (job.running && proc.pid) {
							job.timedOut = true;
							try {
								killProcessTree(proc.pid);
							} catch (error) {
								appendText(`\n[kill error] ${String(error)}\n`);
							}
						}
					}, params.timeout * 1000);
					job.timer.unref?.();
				}
				const onExit = async (annotate?: () => void) => {
					if (!job.running || job.settling) return;
					job.settling = true;
					job.endedAt = Date.now();
					annotate?.();
					if (job.timer) clearTimeout(job.timer);
					await job.log.close();
					job.running = false;
					job.settling = false;
					const observed = job.waiters > 0 || job.terminalObserved;
					for (const watcher of [...job.watchers]) watcher();
					if (!shutdown && !job.killedByTool && !observed) notifyFinished(job);
					updateRunningStatus();
				};
				proc.on("error", (err) => {
					void onExit(() => appendText(`\n[spawn error] ${err.message}\n`));
				});
				proc.on("close", (code) => {
					void onExit(() => {
						job.exitCode = code;
					});
				});
				jobs.set(id, job);
				updateRunningStatus();
				return textResult(
					`Started background job ${id}${params.name ? ` (${params.name})` : ""}, PID ${proc.pid}. You will be notified automatically${
						readyRegex ? " when the output matches notify_on and" : ""
					} when it finishes. Full log: ${job.log.path}`,
				);
			}

			// ---------- foreground ----------
			// Resolve cwd only after this call reaches the queue. That guarantees a
			// preceding concurrent `cd` is visible to the next command.
			const timeoutSec = params.timeout ?? FG_DEFAULT_TIMEOUT_SEC;
			const exec = () => {
				if (signal?.aborted) return Promise.reject(new Error("command aborted"));
				if (currentCwd && !existsSync(currentCwd)) currentCwd = undefined;
				const cwd = currentCwd ?? ctx.cwd;
				return new Promise<ReturnType<typeof textResult>>((resolve, reject) => {
					const proc = spawnPowerShell(
						detected.executable,
						buildPowerShellScript(params.command, CWD_MARKER),
						{ cwd, env: buildToolEnv(ctx) },
					);
					let out = "";
					let pendingCarriageReturn = false;
					let timedOut = false;
					let aborted = false;
					let killError: string | undefined;
					const stop = () => {
						if (!proc.pid) return;
						try {
							killProcessTree(proc.pid);
						} catch (error) {
							killError = String(error);
						}
					};
					const timer =
						timeoutSec > 0
							? setTimeout(() => {
									timedOut = true;
									stop();
								}, timeoutSec * 1000)
							: undefined;
					timer?.unref?.();
					const onAbort = () => {
						aborted = true;
						stop();
					};
					signal?.addEventListener("abort", onAbort, { once: true });
					const appendText = (decoded: string) => {
						let text = decoded;
						if (pendingCarriageReturn) {
							if (text.startsWith("\n")) text = text.slice(1);
							pendingCarriageReturn = false;
						}
						pendingCarriageReturn = text.endsWith("\r");
						text = text.replace(/\r\n?/g, "\n");
						if (!text) return;
						out += text;
						onUpdate?.(textResult(tailChars(out, FG_LIVE_PREVIEW_CHARS)));
					};
					const stdoutDecoder = new StringDecoder("utf8");
					const stderrDecoder = new StringDecoder("utf8");
					proc.stdout?.on("data", (chunk: Buffer) => appendText(stdoutDecoder.write(chunk)));
					proc.stderr?.on("data", (chunk: Buffer) => appendText(stderrDecoder.write(chunk)));
					proc.stdout?.on("end", () => appendText(stdoutDecoder.end()));
					proc.stderr?.on("end", () => appendText(stderrDecoder.end()));
					const cleanup = () => {
						if (timer) clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
					};
					proc.on("error", (err) => {
						cleanup();
						reject(err);
					});
					proc.on("close", (code) => {
						cleanup();
						const notes: string[] = [];
						let text = out;
						const markerIndex = text.lastIndexOf(CWD_MARKER);
						if (markerIndex >= 0) {
							const lineEnd = text.indexOf("\n", markerIndex);
							const dir = text
								.slice(markerIndex + CWD_MARKER.length, lineEnd === -1 ? undefined : lineEnd)
								.trim();
							text = text.slice(0, markerIndex) + (lineEnd === -1 ? "" : text.slice(lineEnd + 1));
							if (dir && !samePath(dir, cwd)) notes.push(`cwd is now ${dir}`);
							if (dir) currentCwd = resolvePath(dir);
						}
						text = text.trim();
						const truncation = truncateTail(text, {
							maxBytes: DEFAULT_MAX_BYTES,
							maxLines: DEFAULT_MAX_LINES,
						});
						if (truncation.truncated) {
							const fullOutputPath = logs.writeForeground(text);
							text = `[output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines, ${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}]\n${truncation.content}\n\nFull output: ${fullOutputPath}`;
						}
						if (timedOut)
							notes.push(
								`command timed out after ${timeoutSec}s and was killed. If this is a dev server or watcher, rerun with run_in_background: true`,
							);
						else if (aborted) notes.push("command aborted");
						else if (code !== 0) notes.push(`exit code: ${code}`);
						if (killError) notes.push(`process-tree cleanup error: ${killError}`);
						if (notes.length > 0) text = text ? `${text}\n\n${notes.join("; ")}` : notes.join("; ");
						resolve(textResult(text || "(no output)"));
					});
				});
			};
			return await new Promise<ReturnType<typeof textResult>>((resolve, reject) => {
				const queued = foregroundChain.then(exec);
				foregroundChain = queued.then(
					() => undefined,
					() => undefined,
				);
				queued.then(resolve, reject);
			});
		},
	});

	// ------------------------------------------------------------------
	// pwsh_job: output (incremental) / wait (blocking) / list / kill
	// ------------------------------------------------------------------
	pi.registerTool({
		name: "pwsh_job",
		label: "pwsh_job",
		description:
			'Manage background jobs started with pwsh run_in_background. action "output": return bounded output produced since the previous check (lines caps it; lines=0 uses the standard 2,000-line/50KB tool limit). The complete log path is always returned. action "wait": block until the job\'s unseen output matches pattern (regex), or the job exits, or timeout seconds pass (default ' +
			WAIT_DEFAULT_TIMEOUT_SEC +
			') — use when you cannot proceed without the result, instead of polling output. action "list": all jobs with status. action "kill": kill the job and its process tree — no completion notification for jobs you kill.',
		promptSnippet: "Background job output / wait / list / kill",
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("output"),
				Type.Literal("wait"),
				Type.Literal("list"),
				Type.Literal("kill"),
			]),
			id: Type.Optional(Type.String({ description: "Job id, e.g. bg-1 (required for output, wait and kill)" })),
			lines: Type.Optional(
				Type.Number({
					minimum: 0,
					description: "output only: max tail lines to return (default 100, 0 = standard 2,000-line/50KB limit)",
				}),
			),
			pattern: Type.Optional(
				Type.String({
					description:
						"wait only: regex tested against output not yet returned to you; returns on first match. Omit to wait for the job to exit.",
				}),
			),
			timeout: Type.Optional(
				Type.Number({
					description: `wait only: seconds before the wait gives up and returns (job keeps running). Default ${WAIT_DEFAULT_TIMEOUT_SEC}.`,
				}),
			),
		}),
		executionMode: "parallel",
		async execute(_toolCallId, params, signal) {
			if (params.action === "list") {
				if (jobs.size === 0) return textResult("No background jobs this session.");
				const rows = [...jobs.values()].map((j) => {
					const cmd = j.command.length > 80 ? `${j.command.slice(0, 80)}…` : j.command;
					return `${j.id}${j.name ? ` (${j.name})` : ""} — ${statusOf(j)} — ${cmd}`;
				});
				return textResult(rows.join("\n"));
			}
			const job = params.id ? jobs.get(params.id) : undefined;
			if (!job) {
				throw new Error(
					`No such job: ${params.id ?? "(id missing)"}. Known jobs: ${[...jobs.keys()].join(", ") || "none"}`,
				);
			}
			if (params.action === "kill") {
				if (!job.running) return textResult(`${job.id} already finished (${statusOf(job)}).`);
				if (!job.proc.pid) throw new Error(`${job.id} has no process id to terminate.`);
				killProcessTree(job.proc.pid);
				job.killedByTool = true;
				notifications.cancel(job.id);
				return textResult(`Killed ${job.id} (PID ${job.proc.pid}). Full log: ${job.log.path}`);
			}
			if (params.action === "wait") {
				let regex: RegExp | undefined;
				if (params.pattern) {
					try {
						regex = new RegExp(params.pattern, "m");
					} catch (err) {
						throw new Error(`Invalid pattern regex: ${String(err)}`);
					}
				}
				const timeoutSec = params.timeout ?? WAIT_DEFAULT_TIMEOUT_SEC;
				// Only output the model hasn't seen counts as a match, so a line
				// already returned by a previous output/wait can't satisfy a new wait.
				const startCursor = job.cursor;
				let matchedLine: string | undefined;
				const outcome = await new Promise<"matched" | "exited" | "timeout" | "aborted">((resolve) => {
					let done = false;
					let timer: NodeJS.Timeout | undefined;
					const finish = (r: "matched" | "exited" | "timeout" | "aborted") => {
						if (done) return;
						done = true;
						job.watchers.delete(check);
						job.waiters--;
						if (timer) clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
						resolve(r);
					};
					const check = () => {
						if (regex) {
							const visibleStart = Math.max(startCursor, job.baseOffset);
							const relativeStart = visibleStart - job.baseOffset;
							const match = regex.exec(job.output.slice(relativeStart));
							if (match) {
								matchedLine = lineAt(job.output, relativeStart + match.index);
								return finish("matched");
							}
						}
						if (!job.running) finish("exited");
					};
					const onAbort = () => finish("aborted");
					job.watchers.add(check);
					job.waiters++;
					if (timeoutSec > 0) {
						timer = setTimeout(() => finish("timeout"), timeoutSec * 1000);
						timer.unref?.();
					}
					signal?.addEventListener("abort", onAbort, { once: true });
					check(); // the condition may already hold (buffered match / already exited)
				});
				if (outcome === "exited") job.terminalObserved = true;
				const fresh = await consumeCursor(job);
				if (outcome === "exited") notifications.cancel(job.id, ["finished"]);
				if (outcome === "matched") notifications.cancel(job.id, ["ready"]);
				const dur = fmtDuration((job.endedAt ?? Date.now()) - job.startedAt);
				const head =
					outcome === "matched"
						? `${job.id} — pattern matched, job still ${statusOf(job)} (runtime ${dur})\nMatched: ${matchedLine}`
						: outcome === "exited"
							? `${job.id} — ${statusOf(job)}, ran ${dur}`
							: outcome === "timeout"
								? `${job.id} — wait timed out after ${timeoutSec}s, job still ${statusOf(job)} (runtime ${dur})`
								: `${job.id} — wait aborted, job still ${statusOf(job)}`;
				const body = boundedToolTail(fresh.text, WAIT_TAIL_LINES).trim();
				const rollover = fresh.missed ? "\n[Some unseen output rolled out of memory; use the full log.]" : "";
				return textResult(
					`${head}\n--- output since last check ---\n${body || "(no output)"}${rollover}\nFull log: ${job.log.path}`,
				);
			}
			// action === "output": incremental since the previous check
			const n = params.lines ?? 100;
			const fresh = await consumeCursor(job);
			if (job.running) notifications.cancel(job.id, ["ready"]);
			else {
				job.terminalObserved = true;
				notifications.cancel(job.id, ["finished"]);
			}
			const source = n === 0 ? job.output : fresh.text;
			const body = boundedToolTail(source, n === 0 ? DEFAULT_MAX_LINES : n);
			const dur = fmtDuration((job.endedAt ?? Date.now()) - job.startedAt);
			const head = `${job.id} — ${statusOf(job)}, ${job.running ? "running for" : "ran"} ${dur}${
				job.truncated ? " (buffer truncated, oldest output dropped)" : ""
			}${n === 0 ? "" : fresh.text ? ", new output since last check:" : ""}`;
			const rollover = fresh.missed ? "\n[Some unseen output rolled out of memory.]" : "";
			return textResult(
				`${head}\n${body.trim() || (n === 0 ? "(no output)" : "(no new output since last check)")}${rollover}\nFull log: ${job.log.path}`,
			);
		},
	});
}
