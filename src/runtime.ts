import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { win32 } from "node:path";

const PROBE_TIMEOUT_MS = 5_000;
const TASKKILL_TIMEOUT_MS = 5_000;
const RUNTIME_ENV = "PI_PWSH_NOTIFY_EXECUTABLE";

export const POWERSHELL_RUNTIME_ENV = RUNTIME_ENV;

export interface PowerShellRuntime {
	executable: string;
	version: string;
}

function unquote(value: string): string {
	const trimmed = value.trim();
	return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1).trim() : trimmed;
}

/** `C:\...` only. win32.isAbsolute also accepts `\tools`, which lands on the current drive. */
function isDrivePath(path: string): boolean {
	return /^[a-zA-Z]:[\\/]/.test(path);
}

function isUncPath(path: string): boolean {
	return /^[\\/]{2}[^\\/?.]/.test(path);
}

function drivePaths(values: Array<string | undefined>): string[] {
	return values.map((value) => unquote(value ?? "")).filter(isDrivePath);
}

function uniqueCandidates(values: string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const value of values) {
		const key = value.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(value);
	}
	return result;
}

/**
 * Absolute PowerShell 7 candidates in preference order. Node searches the cwd
 * first for an unqualified name, so nothing here may depend on it: no
 * where.exe, no bare pwsh.exe, no relative or empty PATH entries.
 *
 * Machine-wide installs outrank PATH, which a session can inherit from a
 * project. UNC PATH entries are skipped because probing one blocks startup on a
 * dead share and sends credentials to whichever host PATH names; the explicit
 * override can still point at a share deliberately.
 */
export function powerShellCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
	const configured = env[RUNTIME_ENV]?.trim();
	if (configured) {
		const explicit = unquote(configured);
		if (!isDrivePath(explicit) && !isUncPath(explicit)) {
			throw new Error(`${RUNTIME_ENV} must be an absolute path such as C:\\...\\pwsh.exe, got: ${configured}.`);
		}
		return [win32.normalize(explicit)];
	}
	return uniqueCandidates([
		...drivePaths([env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]]).map((root) =>
			win32.join(root, "PowerShell", "7", "pwsh.exe"),
		),
		...drivePaths((env.Path ?? env.PATH ?? "").split(win32.delimiter)).map((directory) =>
			win32.join(directory, "pwsh.exe"),
		),
		...drivePaths([env.LOCALAPPDATA]).map((directory) =>
			win32.join(directory, "Microsoft", "WindowsApps", "pwsh.exe"),
		),
	]);
}

// Candidates go straight to the probe: existsSync reports false for the Store
// install's App Execution Alias even though it launches, and a missing file
// fails with ENOENT in well under a millisecond.
function probe(executable: string, env: NodeJS.ProcessEnv): PowerShellRuntime | undefined {
	const script =
		"[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); " +
		"Write-Output ($PSVersionTable.PSEdition + '|' + $PSVersionTable.PSVersion.Major + '|' + $PSVersionTable.PSVersion.ToString())";
	const result = spawnSync(
		executable,
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
		{
			// Keep the project directory out of the probe's DLL search path.
			cwd: win32.dirname(executable),
			encoding: "utf8",
			env,
			timeout: PROBE_TIMEOUT_MS,
			windowsHide: true,
		},
	);
	if (result.status !== 0 || result.error) return undefined;
	const line = result.stdout.trim().split(/\r?\n/).at(-1) ?? "";
	const [edition, majorText, version] = line.split("|");
	const major = Number(majorText);
	if (edition !== "Core" || !Number.isInteger(major) || major < 7 || !version) return undefined;
	return { executable, version };
}

export function resolvePowerShell7(env: NodeJS.ProcessEnv = process.env): PowerShellRuntime {
	const candidates = powerShellCandidates(env);
	for (const executable of candidates) {
		const runtime = probe(executable, env);
		if (runtime) return runtime;
	}
	const configured = env[RUNTIME_ENV]?.trim();
	const hint = configured
		? `${RUNTIME_ENV} points to an unavailable or pre-7 PowerShell: ${configured}`
		: "Install PowerShell 7 with: winget install Microsoft.PowerShell";
	throw new Error(`PowerShell 7 or newer was not found. ${hint}`);
}

const STDIN_BOOTSTRAP = [
	"$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
	"$__pi_source = [Console]::In.ReadToEnd()",
	"& ([ScriptBlock]::Create($__pi_source))",
].join("; ");

export function spawnPowerShell(
	executable: string,
	script: string,
	options: { cwd: string; env: NodeJS.ProcessEnv },
): ChildProcess {
	const proc = spawn(
		executable,
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", STDIN_BOOTSTRAP],
		{
			cwd: options.cwd,
			env: options.env,
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	// A fast spawn failure can close stdin before end(); EPIPE is already
	// reported by the process error event and must not become an uncaught error.
	proc.stdin?.on("error", () => {});
	proc.stdin?.end(script, "utf8");
	return proc;
}

function quotePowerShellLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

export function buildPowerShellScript(command: string, cwdMarker?: string): string {
	const reportCwd = cwdMarker
		? `[Console]::Out.WriteLine(${quotePowerShellLiteral(cwdMarker)} + (Get-Location).Path)`
		: "";
	return [
		"$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
		"$ErrorActionPreference = 'Continue'",
		"$global:LASTEXITCODE = $null",
		"$script:__pi_status_captured = $false",
		"& {",
		command,
		"$script:__pi_ok = $?",
		"$script:__pi_native = $LASTEXITCODE",
		"$script:__pi_status_captured = $true",
		"} | Out-Default",
		"if (-not $script:__pi_status_captured) { $__pi_ok = $?; $__pi_native = $LASTEXITCODE }",
		reportCwd,
		"if ($__pi_ok) { exit 0 }",
		"if ($null -ne $__pi_native -and [int]$__pi_native -ne 0) { exit [int]$__pi_native }",
		"exit 1",
	]
		.filter(Boolean)
		.join("\n");
}

function isProcessRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** A relative SystemRoot/WINDIR is ignored rather than resolved against the cwd. */
function systemDirectory(env: NodeJS.ProcessEnv): string {
	const [windows = "C:\\Windows"] = drivePaths([env.SystemRoot, env.WINDIR]);
	return win32.join(windows, "System32");
}

export function killProcessTree(pid: number, env: NodeJS.ProcessEnv = process.env): void {
	const directory = systemDirectory(env);
	const result = spawnSync(win32.join(directory, "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
		cwd: directory,
		encoding: "utf8",
		timeout: TASKKILL_TIMEOUT_MS,
		windowsHide: true,
	});
	if (result.status !== 0 && isProcessRunning(pid)) {
		const detail = (result.stderr || result.stdout || result.error?.message || `status ${result.status}`).trim();
		throw new Error(`Failed to terminate process tree ${pid}: ${detail}`);
	}
}
