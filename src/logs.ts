import {
	createWriteStream,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { WriteStream } from "node:fs";

const LOG_PREFIX = "pi-pwsh-notify-";
const RETENTION_MS = 24 * 60 * 60 * 1_000;
const OWNER_FILE = ".owner.json";

function safeName(value: string): string {
	const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return cleaned || "output";
}

export class JobLog {
	readonly path: string;
	private readonly stream: WriteStream;
	private closed = false;
	private closePromise: Promise<void> | undefined;
	error: string | undefined;

	constructor(path: string) {
		this.path = path;
		this.stream = createWriteStream(path, { encoding: "utf8" });
		this.stream.on("error", (error) => {
			this.error = error.message;
		});
	}

	write(text: string): void {
		if (!this.closed && !this.error && text) this.stream.write(text);
	}

	close(): Promise<void> {
		if (this.closePromise) return this.closePromise;
		this.closed = true;
		this.closePromise = new Promise<void>((resolve) => {
			if (this.stream.destroyed) return resolve();
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				resolve();
			};
			this.stream.once("error", finish);
			this.stream.end(finish);
		});
		return this.closePromise;
	}
}

export class LogStore {
	private root: string | undefined;
	private foregroundCounter = 0;

	pruneOldLogs(now = Date.now()): void {
		let entries: string[];
		try {
			entries = readdirSync(tmpdir());
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.startsWith(LOG_PREFIX)) continue;
			const path = join(tmpdir(), entry);
			try {
				if (now - statSync(path).mtimeMs <= RETENTION_MS) continue;
				let ownerPid: number | undefined;
				try {
					ownerPid = JSON.parse(readFileSync(join(path, OWNER_FILE), "utf8")).pid;
				} catch {}
				if (ownerPid && isProcessRunning(ownerPid)) continue;
				rmSync(path, { recursive: true, force: true });
			} catch {}
		}
	}

	createJobLog(jobId: string): JobLog {
		return new JobLog(join(this.ensureRoot(), `${safeName(jobId)}.log`));
	}

	createForegroundLog(): JobLog {
		return new JobLog(join(this.ensureRoot(), `fg-${++this.foregroundCounter}.log`));
	}

	writeForeground(text: string): string {
		const path = join(this.ensureRoot(), `fg-${++this.foregroundCounter}.log`);
		writeFileSync(path, text, "utf8");
		return path;
	}

	get directory(): string | undefined {
		return this.root;
	}

	release(): void {
		if (!this.root) return;
		try {
			unlinkSync(join(this.root, OWNER_FILE));
		} catch {}
	}

	private ensureRoot(): string {
		if (this.root) return this.root;
		mkdirSync(tmpdir(), { recursive: true });
		this.root = mkdtempSync(join(tmpdir(), LOG_PREFIX));
		// Resolve any odd temp-provider path spelling once for clean tool output.
		this.root = join(tmpdir(), basename(this.root));
		writeFileSync(join(this.root, OWNER_FILE), JSON.stringify({ pid: process.pid }), "utf8");
		return this.root;
	}
}

function isProcessRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
