import { execFile } from "child_process";
import { constants, promises as fs } from "fs";
import path from "path";
import { promisify } from "util";
import { gitEnvironment } from "./git-lock";

const exec = promisify(execFile);
const MAX_BYTES = 128 * 1024;
const MAX_LINES = 1500;

export interface ChangePreview {
	text: string;
	truncated: boolean;
}

function limitPreview(text: string, truncated = false): ChangePreview {
	const lines = text.split("\n");
	return { text: lines.slice(0, MAX_LINES).join("\n"), truncated: truncated || lines.length > MAX_LINES };
}

export async function readChangePreview(gitBinary: string, repoRoot: string, filePath: string): Promise<ChangePreview> {
	if (!filePath || path.isAbsolute(filePath) || filePath.includes("\0") || filePath.split(/[\\/]/).includes("..")) {
		throw new Error("Choose a file inside the repository.");
	}
	const git = (args: string[]) => exec(gitBinary, ["--literal-pathspecs", ...args], {
		cwd: repoRoot, env: gitEnvironment(), timeout: 10000, maxBuffer: MAX_BYTES,
	});
	let hasHead = true;
	try {
		await git(["rev-parse", "--verify", "--quiet", "HEAD"]);
	} catch (error) {
		if ((error as { code?: number }).code !== 1) throw error;
		hasHead = false;
	}
	if (hasHead) {
		try {
			const result = await git(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "HEAD", "--", filePath]);
			if (result.stdout) return limitPreview(result.stdout);
		} catch (error) {
			const failure = error as { code?: string; stdout?: string };
			if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && failure.stdout) return limitPreview(failure.stdout, true);
			throw error;
		}
		try {
			await git(["ls-files", "--error-unmatch", "--", filePath]);
			return { text: "No uncommitted changes. This file may have changed since the list was refreshed.", truncated: false };
		} catch (error) {
			if ((error as { code?: number }).code !== 1) throw error;
		}
	}

	// Read new files without staging them or following links outside the vault.
	const absolute = path.resolve(repoRoot, filePath);
	const parent = await fs.realpath(path.dirname(absolute));
	const root = await fs.realpath(repoRoot);
	const relative = path.relative(root, parent);
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new Error("Cannot preview a file outside the repository.");
	}
	const target = path.join(parent, path.basename(absolute));
	let stat;
	try {
		stat = await fs.lstat(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { text: "This file no longer exists. Refresh the changes list.", truncated: false };
		throw error;
	}
	if (stat.isSymbolicLink()) return { text: `New symbolic link → ${await fs.readlink(target)}`, truncated: false };
	if (!stat.isFile()) return { text: "Only regular files can be previewed.", truncated: false };
	const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
	try {
		const openedStat = await handle.stat();
		if (!openedStat.isFile() || stat.dev !== openedStat.dev || stat.ino !== openedStat.ino) {
			throw new Error("The file changed. Refresh and try again.");
		}
		const buffer = Buffer.alloc(MAX_BYTES);
		const { bytesRead } = await handle.read(buffer, 0, MAX_BYTES, 0);
		const data = buffer.subarray(0, bytesRead);
		if (data.includes(0)) return { text: `New binary file (${openedStat.size.toLocaleString()} bytes). Open the file in Obsidian to inspect it.`, truncated: false };
		if (openedStat.size === 0) return { text: "New empty file.", truncated: false };
		const text = data.toString("utf8").replace(/\r\n/g, "\n");
		const lines = text ? text.replace(/\n$/, "").split("\n") : [];
		const ending = !text.endsWith("\n") && openedStat.size === bytesRead ? "\n\\ No newline at end of file" : "";
		return limitPreview(`--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join("\n")}${ending}`, openedStat.size > bytesRead);
	} finally {
		await handle.close();
	}
}
