import { execFile } from "child_process";
import { promises as fs, Stats } from "fs";
import path from "path";
import { setTimeout as sleep } from "timers/promises";
import { promisify } from "util";

const exec = promisify(execFile);
const MIN_LOCK_AGE_MS = 60000;

export function gitEnvironment(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	// Obsidian may inherit these from a terminal or a Git hook running in another repo.
	for (const key of Object.keys(env)) {
		if (/^GIT_(DIR|COMMON_DIR|WORK_TREE|IMPLICIT_WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|GRAFT_FILE|SHALLOW_FILE|PREFIX|NAMESPACE|CONFIG|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_(KEY|VALUE)_\d+|GLOB_PATHSPECS|NOGLOB_PATHSPECS|ICASE_PATHSPECS)$/i.test(key)) {
			delete env[key];
		}
	}
	return { ...env, GIT_LITERAL_PATHSPECS: "1", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
}

export function isIndexLockError(error: unknown): boolean {
	const failure = error as { stderr?: string; message?: string } | null;
	const message = failure?.stderr || failure?.message || "";
	return /Unable to create [^\r\n]*[\\/]index\.lock['"]?: File exists/i.test(message);
}

export class GitBusyError extends Error {
	constructor() {
		super("Git is still busy or a previous operation left a lock. Close other Git operations, then try pushing again.");
		this.name = "GitBusyError";
	}
}

// Retry only a command Git refused to start because the index was locked.
// Never replay the entire commit/pull/push sequence.
export async function withIndexLockRetry<T>(
	command: () => Promise<T>,
	onBlocked?: () => Promise<boolean>,
	onWaiting?: () => void,
	delays = [250, 500, 1000, 2000, 2000],
): Promise<T> {
	let attempt = 0;
	for (;;) {
		try {
			return await command();
		} catch (error) {
			if (!isIndexLockError(error)) throw error;
			if (attempt === 0) onWaiting?.();
			if (attempt < delays.length) {
				const delay = delays[attempt++];
				await (typeof window === "undefined"
					? sleep(delay)
					: new Promise<void>((resolve) => window.setTimeout(resolve, delay)));
				continue;
			}
			if (!onBlocked || !await onBlocked()) throw new GitBusyError();
			attempt = 0;
		}
	}
}

export interface LockInspection {
	lockPath: string;
	stat?: Stats;
	canRemove: boolean;
	message: string;
}

// Fail closed: age alone is not evidence that nobody is using a lock.
type ProcessProbe = (binary: string, args: string[], options: { timeout: number; maxBuffer?: number }) => Promise<{ stdout: string; stderr: string }>;

export async function assertNoLockUsers(lockPath: string, run: ProcessProbe = exec): Promise<void> {
	if (process.platform === "win32") {
		throw new Error("Automatic lock removal is unavailable on Windows. Close other Git applications and retry.");
	}
	let result: { stdout: string; stderr: string };
	try {
		result = await run("/bin/ps", ["-A", "-o", "comm="], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
	} catch {
		throw new Error("Could not check running Git operations. Close other Git applications and retry.");
	}
	if (result.stderr.trim()) throw new Error("Could not reliably check running Git operations. Close other Git applications and retry.");
	if (result.stdout.split("\n").some((line) => /^git(?:$|[-.])/i.test(path.basename(line.trim())))) {
		throw new Error("A Git operation is running. Wait for it to finish, then retry.");
	}
	try {
		await run(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof", ["-t", "--", lockPath], { timeout: 5000 });
	} catch (error) {
		const failure = error as { code?: number | string; stdout?: string; stderr?: string };
		// lsof returns 1 with no output when there are no holders.
		if (failure.code === 1 && !failure.stdout?.trim() && !failure.stderr?.trim()) return;
		throw new Error("Could not verify whether the lock is in use. Close other Git applications and retry.");
	}
	throw new Error("Another application has the lock open. Close it, then retry.");
}

export async function inspectIndexLock(
	lockPath: string,
	checkUsers = assertNoLockUsers,
	now = Date.now(),
): Promise<LockInspection> {
	try {
		const stat = await fs.lstat(lockPath);
		if (!stat.isFile()) return { lockPath, canRemove: false, message: "The lock is not a regular file. Retry after checking the repository in your Git application." };
		if (now - Math.max(stat.mtimeMs, stat.ctimeMs) < MIN_LOCK_AGE_MS) {
			return { lockPath, stat, canRemove: false, message: "The lock was created or changed recently. Wait a moment, then retry." };
		}
		await checkUsers(lockPath);
		return { lockPath, stat, canRemove: true, message: "An old lock remains and no local Git operation or application using the lock was detected." };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { lockPath, canRemove: false, message: "The lock has cleared. Retry to continue your push." };
		}
		return { lockPath, canRemove: false, message: error instanceof Error ? error.message : "Could not check the lock. Retry after closing other Git applications." };
	}
}

export async function removeInspectedLock(
	inspection: LockInspection,
	checkUsers = assertNoLockUsers,
): Promise<void> {
	if (!inspection.canRemove || !inspection.stat) throw new Error("The lock has not been verified for removal.");
	await checkUsers(inspection.lockPath);
	let current: Stats;
	try {
		current = await fs.lstat(inspection.lockPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const previous = inspection.stat;
	if (!current.isFile() || current.dev !== previous.dev || current.ino !== previous.ino ||
		current.mtimeMs !== previous.mtimeMs || current.ctimeMs !== previous.ctimeMs || current.size !== previous.size) {
		throw new Error("The lock changed while you were reviewing it. Retry to check it again.");
	}
	await fs.unlink(inspection.lockPath);
}
