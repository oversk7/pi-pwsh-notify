import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { join } from "node:path";

const PROBE_TIMEOUT_MS = 5_000;
const RUNTIME_ENV = "PI_PWSH_NOTIFY_EXECUTABLE";

export const POWERSHELL_RUNTIME_ENV = RUNTIME_ENV;

export interface PowerShellRuntime {
	executable: string;
	version: string;
}

function uniqueCandidates(values: Array<string | undefined>): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const value of values) {
		if (!value) continue;
		const key = value.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(value);
	}
	return result;
}

function pathCandidates(env: NodeJS.ProcessEnv): string[] {
	const explicit = env[RUNTIME_ENV]?.trim();
	if (explicit) return [explicit];

	const where = spawnSync("where.exe", ["pwsh.exe"], {
		encoding: "utf8",
		timeout: PROBE_TIMEOUT_MS,
		windowsHide: true,
	});
	const fromPath = where.status === 0 ? where.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
	return uniqueCandidates([
		...fromPath,
		"pwsh.exe",
		env.ProgramFiles ? join(env.ProgramFiles, "PowerShell", "7", "pwsh.exe") : undefined,
		env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "pwsh.exe") : undefined,
	]);
}

function probe(executable: string, env: NodeJS.ProcessEnv): PowerShellRuntime | undefined {
	const script =
		"[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); " +
		"Write-Output ($PSVersionTable.PSEdition + '|' + $PSVersionTable.PSVersion.Major + '|' + $PSVersionTable.PSVersion.ToString())";
	const result = spawnSync(
		executable,
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
		{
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
	const candidates = pathCandidates(env);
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

export function killProcessTree(pid: number): void {
	const result = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
		encoding: "utf8",
		windowsHide: true,
	});
	if (result.status !== 0 && isProcessRunning(pid)) {
		const detail = (result.stderr || result.stdout || result.error?.message || `status ${result.status}`).trim();
		throw new Error(`Failed to terminate process tree ${pid}: ${detail}`);
	}
}
