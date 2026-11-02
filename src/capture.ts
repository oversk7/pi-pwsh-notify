import type { ChildProcess } from "node:child_process";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { killProcessTree } from "./runtime.js";

/** After the shell exits, how long a descendant may hold its pipes without writing. */
const EXIT_IDLE_MS = 250;

export const OUTPUT_INCOMPLETE_NOTE =
	"a child process kept the output pipes open after the shell exited; capture stopped, so later output is missing and that process may still be running";

export type OutputStream = "stdout" | "stderr";

export interface CaptureResult {
	exitCode: number | null;
	spawnError?: string;
	/** Capture stopped while a descendant still held stdout or stderr open. */
	outputIncomplete: boolean;
}

export interface ProcessCapture {
	readonly done: Promise<CaptureResult>;
	/**
	 * Kill the process tree and report "killed". Once the shell has exited its PID
	 * may belong to another process, so this only stops capture and reports
	 * "released". Throws if the kill fails.
	 */
	terminate(): "killed" | "released";
	/** Stop capturing now and leave the process running. */
	release(): void;
}

/**
 * Decode a process's output and settle when it is finished. That means its
 * pipes closed, or the shell exited and its pipes then went quiet: a daemon that
 * inherited them can otherwise hold 'close' back for as long as it lives.
 */
export function captureProcess(
	proc: ChildProcess,
	onText: (text: string, stream: OutputStream) => void,
	kill: (pid: number) => void = killProcessTree,
): ProcessCapture {
	const result: CaptureResult = { exitCode: null, outputIncomplete: false };
	let exited = false;
	let settled = false;
	let activity = 0;
	let idleTimer: NodeJS.Timeout | undefined;
	let settle!: (value: CaptureResult) => void;
	const done = new Promise<CaptureResult>((resolve) => {
		settle = resolve;
	});

	const openPipe = (stream: Readable | null | undefined, name: OutputStream) => {
		const decoder = new StringDecoder("utf8");
		let pendingCarriageReturn = false;
		const pipe = {
			ended: !stream,
			flush() {
				emit(decoder.end());
			},
			detach() {
				stream?.off("data", onData);
				stream?.off("end", onEnd);
				stream?.off("close", onEnd);
				if (!pipe.ended) {
					// Keep draining: closing the pipe would hand a surviving daemon a
					// broken stdout, which crashes many programs on their next write.
					stream?.on("error", () => {});
					stream?.resume();
					(stream as Socket | null | undefined)?.unref?.();
				}
			},
		};
		// A chunk can end inside a UTF-8 sequence (decoding to nothing, which must
		// not reset the CR state) or between CR and LF (skip that LF next time).
		const emit = (decoded: string) => {
			if (!decoded) return;
			let text = pendingCarriageReturn && decoded.startsWith("\n") ? decoded.slice(1) : decoded;
			pendingCarriageReturn = text.endsWith("\r");
			text = text.replace(/\r\n?/g, "\n");
			if (text) onText(text, name);
		};
		const onData = (chunk: Buffer) => {
			activity++;
			emit(decoder.write(chunk));
			if (exited) armIdle();
		};
		const onEnd = () => {
			if (pipe.ended) return;
			pipe.ended = true;
			pipe.flush();
			if (exited && pipes.every((other) => other.ended)) finish();
		};
		stream?.on("data", onData);
		stream?.on("end", onEnd);
		stream?.on("close", onEnd);
		return pipe;
	};
	const pipes = [openPipe(proc.stdout, "stdout"), openPipe(proc.stderr, "stderr")];

	const onExit = (code: number | null) => {
		exited = true;
		result.exitCode = code;
		if (pipes.every((pipe) => pipe.ended)) finish();
		else armIdle();
	};
	const onClose = (code: number | null) => {
		exited = true;
		result.exitCode = code;
		finish();
	};
	const onError = (error: Error) => {
		result.spawnError = error.message;
		finish();
	};
	proc.once("exit", onExit);
	proc.once("close", onClose);
	proc.once("error", onError);

	function armIdle(): void {
		clearTimeout(idleTimer);
		idleTimer = setTimeout(() => {
			// Give the poll phase one pass, so output queued while the event loop
			// was busy counts as activity instead of being lost.
			const seen = activity;
			setImmediate(() => {
				if (settled) return;
				if (activity === seen) finish();
				else armIdle();
			});
		}, EXIT_IDLE_MS);
	}

	function finish(): void {
		if (settled) return;
		settled = true;
		clearTimeout(idleTimer);
		result.outputIncomplete = pipes.some((pipe) => !pipe.ended);
		for (const pipe of pipes) {
			if (!pipe.ended) pipe.flush();
			pipe.detach();
		}
		proc.off("exit", onExit);
		proc.off("close", onClose);
		proc.off("error", onError);
		settle(result);
	}

	return {
		done,
		terminate() {
			if (exited || settled) {
				finish();
				return "released";
			}
			if (!proc.pid) throw new Error("The process has no id to terminate.");
			kill(proc.pid);
			return "killed";
		},
		release: finish,
	};
}

/** The newest maxChars of text, never starting on half a surrogate pair. */
export function boundedTail(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const start = text.length - maxChars;
	const code = text.charCodeAt(start);
	return text.slice(code >= 0xdc00 && code <= 0xdfff ? start + 1 : start);
}

/** Strips the private cwd report from stdout, even when chunks split it. */
export class CwdReportFilter {
	cwd: string | undefined;
	private pending = "";

	constructor(
		private readonly marker: string,
		private readonly emit: (text: string) => void,
	) {}

	write(text: string): void {
		this.pending += text;
		for (;;) {
			const index = this.pending.indexOf(this.marker);
			if (index < 0) break;
			this.emit(this.pending.slice(0, index));
			this.pending = this.pending.slice(index);
			const lineEnd = this.pending.indexOf("\n");
			if (lineEnd < 0) return;
			this.report(this.pending.slice(0, lineEnd));
			this.pending = this.pending.slice(lineEnd + 1);
		}
		// Hold back anything that could be the start of a marker split across
		// chunks. The marker's first character occurs nowhere else in it.
		const candidate = this.pending.lastIndexOf(this.marker[0]);
		const held = candidate >= 0 && this.marker.startsWith(this.pending.slice(candidate)) ? candidate : this.pending.length;
		this.emit(this.pending.slice(0, held));
		this.pending = this.pending.slice(held);
	}

	/** Call once the stream has ended. */
	flush(): void {
		if (this.pending.startsWith(this.marker)) this.report(this.pending);
		else this.emit(this.pending);
		this.pending = "";
	}

	private report(line: string): void {
		this.cwd = line.slice(this.marker.length).trim() || undefined;
	}
}
