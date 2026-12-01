import {
	App,
	ItemView,
	Menu,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	setIcon,
	TAbstractFile,
	TFile,
	WorkspaceLeaf,
	normalizePath,
	moment,
} from "obsidian";
import { execFile, spawn } from "child_process";
import { promises as fs } from "fs";
import path from "path";
import { promisify } from "util";

import { gitEnvironment, withIndexLockRetry, inspectIndexLock, removeInspectedLock, LockInspection, GitBusyError } from "./git-lock";

import { readChangePreview, ChangePreview } from "./change-preview";

const DEFAULT_DATE_FORMAT = "YYYY-MM-DD HH:mm:ss";
const VIEW_TYPE_EASY_PUSH = "easy-push-view";
const DEFAULT_COMMIT_MESSAGE = "update content";
const DEFAULT_BRANCH = "main";
const FILE_LIST_PAGE_SIZE = 500;
const NO_GIT_ENTRY_LIMIT = Number.MAX_SAFE_INTEGER;
const PATHSPEC_STDIN_FILE_COUNT = 100;
const PATHSPEC_STDIN_ARG_LENGTH = 20000;
const LOCAL_GIT_STREAM_BUDGET_MS = 5000;
const LOCAL_GIT_IGNORE_BUDGET_MS = 2000;
const NETWORK_GIT_TIMEOUT_MS = 120000;
const FILE_EXPLORER_PATH_SELECTOR = [
	".nav-file-title[data-path]",
	".nav-folder-title[data-path]",
	".tree-item-self[data-path]",
	".workspace-leaf-content[data-type='file-explorer'] [data-path]",
].join(", ");
const COMMON_GIT_PATHS = [
	"/usr/bin/git",
	"/opt/homebrew/bin/git",
	"/usr/local/bin/git",
];

const execFileAsync = promisify(execFile);

interface EasyPushSettings {
	repoPath: string;
	pushFolderPath: string;
	commitMessage: string;
	commitMessageMode: "custom" | "timestamp";
	dateFormat: string;
	lastSuccessfulPush: string;
	pullBeforePush: boolean;
	showFolderStatusMarkers: boolean;
	gitBinaryPath: string;
	defaultBranch: string;
}

const DEFAULT_SETTINGS: EasyPushSettings = {
	repoPath: "",
	pushFolderPath: "",
	commitMessage: DEFAULT_COMMIT_MESSAGE,
	commitMessageMode: "custom",
	dateFormat: DEFAULT_DATE_FORMAT,
	lastSuccessfulPush: "",
	pullBeforePush: true,
	showFolderStatusMarkers: false,
	gitBinaryPath: "git",
	defaultBranch: DEFAULT_BRANCH,
};

type PushState = "pushed" | "unpushed";
type FileFilter = "changed" | "all";

interface PushFile {
	repoPath: string;
	vaultPath: string;
	displayPath: string;
	state: PushState;
	statusText: string;
	exists: boolean;
}

interface PushFilesResult {
	files: PushFile[];
	totalFiles: number;
	changedFiles: number;
	limited: boolean;
}

interface ChangeEntry {
	filePath: string;
	statusText: string;
	exists: boolean;
}

interface GitCommandResult {
	command: string;
	stdout: string;
	stderr: string;
}

interface GitCommandExitResult extends GitCommandResult {
	code: number;
}

interface PushResult {
	commands: GitCommandResult[];
	fileCount: number;
	commitCount: number;
	commitHash: string;
	branch: string;
	upstream: string;
}

interface SyncStatus {
	ahead: number;
	behind: number;
	branch: string;
	upstream: string;
	hasUpstream: boolean;
}

interface PushBranchStatus {
	targetBranch: string;
	currentBranch: string;
	localExists: boolean;
	remoteExists: boolean;
}

interface GitEntriesResult {
	entries: string[];
	limited: boolean;
}

interface ChangeEntriesResult {
	entries: ChangeEntry[];
	limited: boolean;
}

interface PushScope {
	repoPath: string;
	scope: string;
	vaultScope: string;
	displayBase: string;
}

interface FileExplorerPathTarget {
	vaultPath: string;
	target: HTMLElement;
	isFolder: boolean;
}

interface PushConfirmationOptions {
	timestampCommitMessage?: boolean;
	dateFormat?: string;
	previewFile?: (filePath: string) => void;
	title: string;
	files: string[];
	commitMessage: string;
	branchName: string;
	pullBeforePush: boolean;
	limited?: boolean;
	pendingCommits?: number;
}

interface PushConfirmationResult {
	commitMessage: string;
	branchName: string;
	pullBeforePush: boolean;
}

interface BranchChoiceOptions {
	title: string;
	message: string;
	details: BranchChoiceDetail[];
	branchName: string;
	suggestedBranchName: string;
	allowContinue: boolean;
}

interface BranchChoiceDetail {
	label: string;
	value: string;
	branch?: boolean;
}

interface RepositorySetupStatus {
	repoPath: string;
	hasRepo: boolean;
	branch: string;
	remoteUrl: string | null;
	hasUpstream: boolean;
	ready: boolean;
}

interface RepositorySetupOptions {
	remoteUrl: string;
	branch: string;
}

class GitService {
	constructor(
		private readonly getSettings: () => EasyPushSettings,
		private readonly getDefaultRepoPath: () => string | null,
		private readonly recoverLock: (lockPath: string) => Promise<boolean>,
		private readonly onWaiting: () => void,
		private readonly getConfigDir: () => string = () => "",
	) {}

	async getFilePreview(filePath: string): Promise<ChangePreview> {
		const scope = await this.getPushScope();
		if (!isWithinScope(filePath, scope.scope) || isDefaultExcludedPushPath(filePath, this.getConfigDir())) {
			throw new Error("Choose a file inside your push folder.");
		}
		const binary = this.getSettings().gitBinaryPath || "git";
		try {
			return await readChangePreview(binary, scope.repoPath, filePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.isAbsolute(binary)) throw error;
			for (const fallback of COMMON_GIT_PATHS) {
				try {
					return await readChangePreview(fallback, scope.repoPath, filePath);
				} catch (fallbackError) {
					if ((fallbackError as NodeJS.ErrnoException).code !== "ENOENT") throw fallbackError;
				}
			}
			throw error;
		}
	}

	async getPushFiles(filter: FileFilter, limit = FILE_LIST_PAGE_SIZE): Promise<PushFilesResult> {
		return filter === "all" ? this.getAllPushFiles(limit) : this.getChangedPushFiles(limit);
	}

	async getChangedPushFileCount(): Promise<number> {
		const pushScope = await this.getPushScope();
		return this.countChangedPushFiles(pushScope);
	}

	async getSyncStatus(): Promise<SyncStatus> {
		const repoPath = await this.getRepoRoot();
		return this.getSyncStatusForRepo(repoPath);
	}

	async getCurrentBranch(defaultBranch: string): Promise<string> {
		const repoPath = await this.getRepoRoot();
		return await this.currentBranch(repoPath) || normalizeBranchName(defaultBranch || this.getSettings().defaultBranch || DEFAULT_BRANCH);
	}

	async getPushStatesForPaths(repoPaths: string[]): Promise<Map<string, PushState>> {
		const repoPath = await this.getRepoRoot();
		const requestedPaths = uniqueRepoPaths(repoPaths);
		const pushPaths = await this.excludeIgnoredPaths(repoPath, requestedPaths);
		const pathStates = await this.getUnpushedStatesForRepoPaths(repoPath, pushPaths);

		if (pushPaths.length === 0) {
			return pathStates;
		}

		const pushedCandidatePaths = pushPaths.filter((filePath) => !pathStates.has(filePath));
		const trackedResult = pushedCandidatePaths.length > 0
			? await this.readGitEntries(() => this.trackedPaths(repoPath, pushedCandidatePaths, pathStateQueryLimit(pushedCandidatePaths.length)))
			: { entries: [], limited: false };
		for (const filePath of trackedResult.entries) {
			for (const pushPath of pushedCandidatePaths) {
				if (isRepoPathMatch(filePath, pushPath)) {
					pathStates.set(pushPath, "pushed");
				}
			}
		}

		return pathStates;
	}

	async getUnpushedStatesForPaths(repoPaths: string[]): Promise<Map<string, PushState>> {
		const repoPath = await this.getRepoRoot();
		const requestedPaths = uniqueRepoPaths(repoPaths);
		const pushPaths = await this.excludeIgnoredPaths(repoPath, requestedPaths);
		return this.getUnpushedStatesForRepoPaths(repoPath, pushPaths);
	}

	private async getUnpushedStatesForRepoPaths(repoPath: string, pushPaths: string[]): Promise<Map<string, PushState>> {
		const pathStates = new Map<string, PushState>();

		if (pushPaths.length === 0) {
			return pathStates;
		}

		const queryLimit = pathStateQueryLimit(pushPaths.length);
		const changedResult = await this.changedPaths(repoPath, pushPaths, queryLimit);
		for (const entry of changedResult.entries) {
			for (const pushPath of pushPaths) {
				if (isRepoPathMatch(entry.filePath, pushPath)) {
					pathStates.set(pushPath, "unpushed");
				}
			}
		}

		const unchangedPaths = pushPaths.filter((filePath) => !pathStates.has(filePath));
		const unpushedResult = unchangedPaths.length > 0
			? await this.readGitEntries(() => this.unpushedPaths(repoPath, unchangedPaths, pathStateQueryLimit(unchangedPaths.length)))
			: { entries: [], limited: false };
		for (const filePath of unpushedResult.entries) {
			for (const pushPath of unchangedPaths) {
				if (isRepoPathMatch(filePath, pushPath)) {
					pathStates.set(pushPath, "unpushed");
				}
			}
		}

		return pathStates;
	}

	private async getChangedPushFiles(limit: number): Promise<PushFilesResult> {
		const pushScope = await this.getPushScope();
		const changeResult = await this.changedPathspecFiles(
			pushScope.repoPath,
			["--", pushScope.scope],
			limit,
			limit === NO_GIT_ENTRY_LIMIT ? 0 : LOCAL_GIT_STREAM_BUDGET_MS,
		);
		const files = changeResult.entries.map((entry) => this.changeEntryToPushFile(entry, pushScope));
		files.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
		const changedFileCount = changeResult.limited
			? await this.countChangedPushFiles(pushScope)
			: files.length;

		return {
			files,
			totalFiles: files.length,
			changedFiles: changedFileCount,
			limited: changeResult.limited,
		};
	}

	private async getAllPushFiles(limit: number): Promise<PushFilesResult> {
		const pushScope = await this.getPushScope();
		const changeResult = await this.changedPathspecFiles(
			pushScope.repoPath,
			["--", pushScope.scope],
			NO_GIT_ENTRY_LIMIT,
			0,
		);
		const changedFiles = changeResult.entries
			.map((entry) => this.changeEntryToPushFile(entry, pushScope))
			.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
		const changedPathSet = new Set(changedFiles.map((file) => file.repoPath));
		const trackedResult = await this.readGitEntries(() =>
			this.trackedFiles(pushScope.repoPath, pushScope.scope, NO_GIT_ENTRY_LIMIT, 0),
		);
		const trackedFiles = await this.excludeIgnoredPaths(pushScope.repoPath, trackedResult.entries, 0);
		const pushedFiles = trackedFiles
			.filter((filePath) => !changedPathSet.has(filePath))
			.map((filePath): PushFile => ({
				repoPath: filePath,
				vaultPath: toDisplayPath(filePath, pushScope.vaultScope),
				displayPath: toDisplayPath(filePath, pushScope.displayBase),
				state: "pushed",
				statusText: "Pushed",
				exists: true,
			}))
			.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
		const visiblePushedFiles = pushedFiles.slice(0, limit);
		const files = [...changedFiles, ...visiblePushedFiles];

		return {
			files,
			totalFiles: changedFiles.length + pushedFiles.length,
			changedFiles: changedFiles.length,
			limited: pushedFiles.length > visiblePushedFiles.length,
		};
	}

	private async countChangedPushFiles(pushScope: PushScope): Promise<number> {
		const changeResult = await this.changedPathspecFiles(
			pushScope.repoPath,
			["--", pushScope.scope],
			NO_GIT_ENTRY_LIMIT,
			0,
		);
		return changeResult.entries.length;
	}

	private getChangeEntryForPath(entries: ChangeEntry[], filePath: string): ChangeEntry | null {
		for (const entry of entries) {
			if (isRepoPathMatch(entry.filePath, filePath) || isRepoPathMatch(filePath, entry.filePath)) {
				return entry;
			}
		}

		return null;
	}

	async pushFiles(files: string[], commitMessage: string, branchName: string, pullBeforePush: boolean): Promise<PushResult> {
		const pushFiles = uniqueRepoPaths(files);
		if (pushFiles.length === 0) {
			throw new Error("No files selected.");
		}

		const pushScope = await this.getPushScope();
		const { repoPath } = pushScope;
		const configDir = this.getConfigDir();
		if (pushFiles.some((filePath) => !isWithinScope(filePath, pushScope.scope) || isDefaultExcludedPushPath(filePath, configDir))) {
			throw new Error("Choose files inside your push folder.");
		}
		const commands: GitCommandResult[] = [];
		const targetBranch = await this.checkoutPushBranch(repoPath, commands, branchName);
		const syncBefore = await this.getSyncStatusForRepo(repoPath);
		const stagedByPush = await this.stageUntrackedPushFiles(repoPath, pushFiles);
		commands.push(...stagedByPush.commands);
		try {
			commands.push(await this.gitWithPathspec(["commit", "--only", "-m", commitMessage || DEFAULT_COMMIT_MESSAGE], pushFiles, repoPath));
		} catch (error) {
			if (!(error instanceof GitBusyError)) await this.rollbackStagedPushFiles(repoPath, stagedByPush.filePaths);
			throw error;
		}
		await this.pushAfterOptionalRebase(repoPath, commands, pullBeforePush, syncBefore, targetBranch);

		const remainingChanges = await this.changedPathspecFiles(repoPath, ["--", pushScope.scope], NO_GIT_ENTRY_LIMIT, 0);
		const remainingSelectedChanges = remainingChanges.entries.filter((entry) =>
			pushFiles.some((filePath) => isRepoPathMatch(entry.filePath, filePath) || isRepoPathMatch(filePath, entry.filePath)),
		);
		if (remainingSelectedChanges.length > 0) {
			const firstRemaining = remainingSelectedChanges[0]?.filePath ?? "unknown file";
			throw new Error(
				`Git still reports ${remainingSelectedChanges.length} selected file(s) changed after pushing. First remaining file: ${firstRemaining}`,
			);
		}

		const syncAfter = await this.getSyncStatusForRepo(repoPath);
		if (syncAfter.ahead > 0) {
			throw new Error(`Git still reports ${syncAfter.ahead} commit(s) not pushed after pushing.`);
		}

		return {
			commands,
			fileCount: pushFiles.length,
			commitCount: syncBefore.ahead + 1,
			commitHash: await this.headCommitHash(repoPath),
			branch: targetBranch,
			upstream: syncAfter.upstream || await this.upstreamBranch(repoPath),
		};
	}

	async pushAll(commitMessage: string, branchName: string): Promise<PushResult> {
		const changedFiles = (await this.getChangedPushFiles(NO_GIT_ENTRY_LIMIT)).files.map((file) => file.repoPath);
		return this.pushFiles(changedFiles, commitMessage, branchName, true);
	}

	private async stageUntrackedPushFiles(repoPath: string, pushFiles: string[]): Promise<{ commands: GitCommandResult[]; filePaths: string[] }> {
		const untrackedResult = await this.readGitEntries(() =>
			this.untrackedFiles(repoPath, ["--", ...pushFiles], NO_GIT_ENTRY_LIMIT, 0),
		);
		const untrackedFiles = uniqueRepoPaths(untrackedResult.entries);
		if (untrackedFiles.length === 0) {
			return { commands: [], filePaths: [] };
		}

		try {
			return {
				commands: [await this.gitWithPathspec(["add"], untrackedFiles, repoPath)],
				filePaths: untrackedFiles,
			};
		} catch (error) {
			if (!(error instanceof GitBusyError)) await this.rollbackStagedPushFiles(repoPath, untrackedFiles);
			throw error;
		}
	}

	private async rollbackStagedPushFiles(repoPath: string, filePaths: string[]) {
		if (filePaths.length === 0) {
			return;
		}

		try {
			await this.gitWithPathspec(["rm", "--cached", "-r", "--ignore-unmatch"], filePaths, repoPath);
		} catch {
			// Best-effort cleanup only. The original push error is more useful to show.
		}
	}

	async pushPendingCommits(): Promise<PushResult> {
		const repoPath = await this.getRepoRoot();
		const syncBefore = await this.getSyncStatusForRepo(repoPath);
		if (syncBefore.ahead === 0) {
			throw new Error("No pending commits to push.");
		}

		const commands: GitCommandResult[] = [];
		await this.pushAfterOptionalRebase(repoPath, commands, this.getSettings().pullBeforePush, syncBefore, syncBefore.branch);

		const syncAfter = await this.getSyncStatusForRepo(repoPath);
		if (syncAfter.ahead > 0) {
			throw new Error(`Git still reports ${syncAfter.ahead} commit(s) not pushed after pushing.`);
		}

		return {
			commands,
			fileCount: 0,
			commitCount: syncBefore.ahead,
			commitHash: await this.headCommitHash(repoPath),
			branch: syncAfter.branch || syncBefore.branch,
			upstream: syncAfter.upstream || syncBefore.upstream,
		};
	}

	async getRepoRoot(): Promise<string> {
		const startingPath = await this.getStartingPath();

		try {
			const result = await this.runGit(["rev-parse", "--show-toplevel"], startingPath);
			return parseGitAbsolutePath(result.stdout);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`Easy Push could not find a git repository from ${startingPath}. Open a vault inside your local cloned repo, or set Repo path to that local repo folder. ${message}`,
			);
		}
	}

	async getRepoSetupStatus(): Promise<RepositorySetupStatus> {
		const startingPath = await this.getStartingPath();
		let repoPath = startingPath;
		let hasRepo = true;
		let branch = normalizeBranchName(this.getSettings().defaultBranch);
		let remoteUrl: string | null = null;
		let hasUpstream = false;

		try {
			const result = await this.runGit(["rev-parse", "--show-toplevel"], startingPath);
			repoPath = parseGitAbsolutePath(result.stdout);
		} catch {
			hasRepo = false;
		}

		if (hasRepo) {
			branch = await this.currentBranch(repoPath) || branch;
			remoteUrl = await this.originRemoteUrl(repoPath);
			hasUpstream = await this.hasUpstream(repoPath);
		}

		return {
			repoPath,
			hasRepo,
			branch,
			remoteUrl,
			hasUpstream,
			ready: hasRepo && Boolean(remoteUrl),
		};
	}

	async setupRepository(options: RepositorySetupOptions): Promise<GitCommandResult[]> {
		const remoteUrl = options.remoteUrl.trim();
		const branch = normalizeBranchName(options.branch);
		const commands: GitCommandResult[] = [];
		const startingPath = await this.getStartingPath();
		let status = await this.getRepoSetupStatus();
		let repoPath = status.repoPath;

		if (!status.hasRepo) {
			await this.assertValidBranchName(startingPath, branch);
			commands.push(await this.runGit(["init"], startingPath));
			repoPath = startingPath;
			commands.push(await this.runGit(["branch", "-M", "--", branch], repoPath));
			status = {
				repoPath,
				hasRepo: true,
				branch,
				remoteUrl: null,
				hasUpstream: false,
				ready: false,
			};
		}

		if (!remoteUrl) {
			if (status.remoteUrl) {
				commands.push(await this.runGit(["remote", "remove", "origin"], repoPath));
			}
			return commands;
		}

		if (status.remoteUrl) {
			commands.push(await this.runGit(["remote", "set-url", "--", "origin", remoteUrl], repoPath));
		} else {
			commands.push(await this.runGit(["remote", "add", "--", "origin", remoteUrl], repoPath));
		}

		return commands;
	}

	async getPushScope(): Promise<PushScope> {
		const repoPath = await this.getRepoRoot();
		const vaultBasePath = this.getDefaultRepoPath();
		const vaultScope = vaultBasePath ? relativeRepoPath(repoPath, vaultBasePath) : "";
		const pushFolder = normalizeRepoPath(this.getSettings().pushFolderPath);
		const displayBase = resolvePushBase(vaultScope, pushFolder);

		return {
			repoPath,
			scope: displayBase || ".",
			vaultScope,
			displayBase,
		};
	}

	private async trackedFiles(repoPath: string, scope: string, limit: number, budgetMs?: number): Promise<GitEntriesResult> {
		return this.trackedPathspecFiles(repoPath, ["--", scope], limit, budgetMs);
	}

	private async changedFiles(repoPath: string, scope: string, limit: number): Promise<ChangeEntriesResult> {
		return this.changedPathspecFiles(repoPath, ["--", scope], limit);
	}

	private async trackedPaths(repoPath: string, repoPaths: string[], limit: number): Promise<GitEntriesResult> {
		return this.trackedPathspecFiles(repoPath, ["--", ...repoPaths], limit);
	}

	private async unpushedPaths(repoPath: string, repoPaths: string[], limit: number): Promise<GitEntriesResult> {
		if (!await this.hasUpstream(repoPath)) {
			return { entries: [], limited: false };
		}

		return this.gitEntries(["diff", "--name-only", "-z", "@{u}...HEAD", "--", ...repoPaths], repoPath, limit);
	}

	private async changedPaths(repoPath: string, repoPaths: string[], limit: number): Promise<ChangeEntriesResult> {
		return this.changedPathspecFiles(repoPath, ["--", ...repoPaths], limit);
	}

	private async trackedPathspecFiles(repoPath: string, pathspec: string[], limit: number, budgetMs?: number): Promise<GitEntriesResult> {
		return this.gitEntries(["ls-files", "-z", ...pathspec], repoPath, limit, budgetMs);
	}

	private async changedPathspecFiles(
		repoPath: string,
		pathspec: string[],
		limit: number,
		budgetMs = LOCAL_GIT_STREAM_BUDGET_MS,
	): Promise<ChangeEntriesResult> {
		const entries = new Map<string, ChangeEntry>();
		let limited = false;
		const deadline = budgetMs > 0 ? Date.now() + budgetMs : 0;
		const remainingBudget = () => budgetMs > 0 ? Math.max(0, deadline - Date.now()) : 0;
		const collectionLimit = Math.max(limit, Math.min(limit * 4, 5000));

		const addEntry = (entry: ChangeEntry) => {
			if (entries.size >= collectionLimit && !entries.has(entry.filePath)) {
				limited = true;
				return;
			}
			entries.set(entry.filePath, entry);
		};

		const stagedResult = await this.readChangeEntries(() => this.stagedFiles(repoPath, pathspec, collectionLimit, remainingBudget()));
		limited = limited || stagedResult.limited;
		for (const entry of stagedResult.entries) {
			addEntry(entry);
		}

		const deletedLimit = Math.max(collectionLimit - entries.size, 0);
		const deletedResult = deletedLimit > 0
			? await this.readGitEntries(() => this.deletedFiles(repoPath, pathspec, deletedLimit, remainingBudget()))
			: { entries: [], limited: true };
		limited = limited || deletedResult.limited;
		for (const filePath of deletedResult.entries) {
			if (!entries.has(filePath)) {
				addEntry({ filePath, statusText: "Deleted", exists: false });
			}
		}

		const modifiedLimit = Math.max(collectionLimit - entries.size, 0);
		const modifiedResult = modifiedLimit > 0
			? await this.readGitEntries(() => this.modifiedFiles(repoPath, pathspec, modifiedLimit, remainingBudget()))
			: { entries: [], limited: true };
		limited = limited || modifiedResult.limited;
		for (const filePath of modifiedResult.entries) {
			if (!entries.has(filePath)) {
				addEntry({ filePath, statusText: "Modified", exists: true });
			}
		}

		const untrackedLimit = Math.max(collectionLimit - entries.size, 0);
		const untrackedResult = untrackedLimit > 0
			? await this.readGitEntries(() => this.untrackedFiles(repoPath, pathspec, untrackedLimit, remainingBudget()))
			: { entries: [], limited: true };
		limited = limited || untrackedResult.limited;
		for (const filePath of untrackedResult.entries) {
			if (!entries.has(filePath)) {
				addEntry({
					filePath,
					statusText: filePath.endsWith("/") ? "Untracked folder" : "Untracked",
					exists: true,
				});
			}
		}

		const filteredEntries = await this.excludeIgnoredChangeEntries(
			repoPath,
			Array.from(entries.values()),
			budgetMs > 0 ? LOCAL_GIT_IGNORE_BUDGET_MS : 0,
		);

		return {
			entries: filteredEntries.slice(0, limit),
			limited: limited || filteredEntries.length > limit,
		};
	}

	private changeEntryToPushFile(entry: ChangeEntry, pushScope: PushScope): PushFile {
		return {
			repoPath: entry.filePath,
			vaultPath: toDisplayPath(entry.filePath, pushScope.vaultScope),
			displayPath: toDisplayPath(entry.filePath, pushScope.displayBase),
			state: "unpushed",
			statusText: entry.statusText,
			exists: entry.exists,
		};
	}

	private async stagedFiles(repoPath: string, pathspec: string[], limit: number, budgetMs?: number): Promise<ChangeEntriesResult> {
		const result = await this.gitEntries(["diff", "--cached", "--name-status", "-z", ...pathspec], repoPath, limit * 3, budgetMs);
		return {
			entries: parseNameStatusEntries(result.entries, limit),
			limited: result.limited,
		};
	}

	private async deletedFiles(repoPath: string, pathspec: string[], limit: number, budgetMs?: number): Promise<GitEntriesResult> {
		return this.gitEntries(["ls-files", "-z", "-d", ...pathspec], repoPath, limit, budgetMs);
	}

	private async modifiedFiles(repoPath: string, pathspec: string[], limit: number, budgetMs?: number): Promise<GitEntriesResult> {
		return this.gitEntries(["ls-files", "-z", "-m", ...pathspec], repoPath, limit, budgetMs);
	}

	private async untrackedFiles(repoPath: string, pathspec: string[], limit: number, budgetMs?: number): Promise<GitEntriesResult> {
		return this.gitEntries([
			"ls-files",
			"-z",
			"--others",
			"--exclude-standard",
			...pathspec,
		], repoPath, limit, budgetMs);
	}

	private async excludeIgnoredChangeEntries(repoPath: string, entries: ChangeEntry[], budgetMs = LOCAL_GIT_IGNORE_BUDGET_MS): Promise<ChangeEntry[]> {
		const pushPaths = await this.excludeIgnoredPaths(repoPath, entries.map((entry) => entry.filePath), budgetMs);
		const pushPathSet = new Set(pushPaths);
		return entries.filter((entry) => pushPathSet.has(entry.filePath));
	}

	private async excludeIgnoredPaths(repoPath: string, filePaths: string[], budgetMs = LOCAL_GIT_IGNORE_BUDGET_MS): Promise<string[]> {
		const configDir = this.getConfigDir();
		const pushPaths = uniqueRepoPaths(filePaths).filter((filePath) => !isDefaultExcludedPushPath(filePath, configDir));
		if (pushPaths.length === 0) {
			return [];
		}

		const ignoredResult = await this.readGitEntries(() =>
			this.ignoredFiles(repoPath, pushPaths, budgetMs),
		);
		const ignoredPaths = new Set(ignoredResult.entries);
		return pushPaths.filter((filePath) => !ignoredPaths.has(filePath));
	}

	private async ignoredFiles(repoPath: string, filePaths: string[], budgetMs: number): Promise<GitEntriesResult> {
		return this.gitEntriesFromStdin([
			"check-ignore",
			"--no-index",
			"-z",
			"--stdin",
		], repoPath, filePaths, filePaths.length, budgetMs, [0, 1]);
	}

	private async readChangeEntries(read: () => Promise<ChangeEntriesResult>): Promise<ChangeEntriesResult> {
		try {
			return await read();
		} catch {
			return { entries: [], limited: true };
		}
	}

	private async readGitEntries(read: () => Promise<GitEntriesResult>): Promise<GitEntriesResult> {
		try {
			return await read();
		} catch {
			return { entries: [], limited: true };
		}
	}

	private async git(args: string[], cwd?: string): Promise<GitCommandResult> {
		const repoPath = cwd ?? await this.getRepoRoot();
		return this.runGit(args, repoPath);
	}

	private async gitWithPathspec(baseArgs: string[], files: string[], cwd: string): Promise<GitCommandResult> {
		if (shouldUsePathspecStdin(files)) {
			return this.runGitWithStdin(
				[...baseArgs, "--pathspec-from-file=-", "--pathspec-file-nul"],
				cwd,
				`${files.join("\0")}\0`,
				" <pathspecs from stdin>",
			);
		}

		return this.git([...baseArgs, "--", ...files], cwd);
	}

	private async gitEntries(args: string[], cwd: string, limit: number, budgetMs = gitStreamBudgetMs(args)): Promise<GitEntriesResult> {
		const settings = this.getSettings();
		const gitBinary = settings.gitBinaryPath || "git";
		try {
			const result = await collectGitEntries(gitBinary, args, cwd, limit, budgetMs);
			return {
				entries: result.entries.map((entry) => normalizeRepoPath(entry)).filter((entry) => entry.length > 0),
				limited: result.limited,
			};
		} catch (error) {
			const failed = error as { code?: string };
			if (failed.code === "ENOENT" && !path.isAbsolute(gitBinary)) {
				for (const fallback of COMMON_GIT_PATHS) {
					try {
						const result = await collectGitEntries(fallback, args, cwd, limit, budgetMs);
						return {
							entries: result.entries.map((entry) => normalizeRepoPath(entry)).filter((entry) => entry.length > 0),
							limited: result.limited,
						};
					} catch (fallbackError) {
						const fallbackFailure = fallbackError as { code?: string };
						if (fallbackFailure.code !== "ENOENT") {
							throw fallbackError;
						}
					}
				}
			}

			throw error;
		}
	}

	private async gitEntriesFromStdin(
		args: string[],
		cwd: string,
		inputEntries: string[],
		limit: number,
		budgetMs: number,
		successExitCodes: number[],
	): Promise<GitEntriesResult> {
		const settings = this.getSettings();
		const gitBinary = settings.gitBinaryPath || "git";
		try {
			const result = await collectGitEntriesFromStdin(
				gitBinary,
				args,
				cwd,
				inputEntries,
				limit,
				budgetMs,
				successExitCodes,
			);
			return {
				entries: result.entries.map((entry) => normalizeRepoPath(entry)).filter((entry) => entry.length > 0),
				limited: result.limited,
			};
		} catch (error) {
			const failed = error as { code?: string };
			if (failed.code === "ENOENT" && !path.isAbsolute(gitBinary)) {
				for (const fallback of COMMON_GIT_PATHS) {
					try {
						const result = await collectGitEntriesFromStdin(
							fallback,
							args,
							cwd,
							inputEntries,
							limit,
							budgetMs,
							successExitCodes,
						);
						return {
							entries: result.entries.map((entry) => normalizeRepoPath(entry)).filter((entry) => entry.length > 0),
							limited: result.limited,
						};
					} catch (fallbackError) {
						const fallbackFailure = fallbackError as { code?: string };
						if (fallbackFailure.code !== "ENOENT") {
							throw fallbackError;
						}
					}
				}
			}

			throw error;
		}
	}

	private async getStartingPath(): Promise<string> {
		const settings = this.getSettings();
		const rawRepoPath = settings.repoPath.trim();
		if (isRemoteRepoPath(rawRepoPath)) {
			throw new Error(
					"Easy Push works from your local clone. Use the local folder path, or leave Repo path empty to auto-detect the Git repo from this vault.",
			);
		}

		const startingPath = rawRepoPath ? path.resolve(rawRepoPath) : this.getDefaultRepoPath();
		if (!startingPath) {
			throw new Error("Easy Push could not find this vault's local folder.");
		}

		await assertLocalFolderPath(startingPath);
		return startingPath;
	}

	private async currentBranch(repoPath: string): Promise<string> {
		try {
			const result = await this.runGit(["branch", "--show-current"], repoPath);
			return normalizeBranchName(result.stdout.trim());
		} catch {
			return "";
		}
	}

	private async originRemoteUrl(repoPath: string): Promise<string | null> {
		try {
			const result = await this.runGit(["remote", "get-url", "origin"], repoPath);
			const remoteUrl = result.stdout.trim();
			return remoteUrl || null;
		} catch {
			return null;
		}
	}

	private async hasUpstream(repoPath: string): Promise<boolean> {
		try {
			await this.runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], repoPath);
			return true;
		} catch {
			return false;
		}
	}

	async getPushBranchStatus(branchName: string): Promise<PushBranchStatus> {
		const repoPath = await this.getRepoRoot();
		const targetBranch = normalizeBranchName(branchName || this.getSettings().defaultBranch || DEFAULT_BRANCH);
		await this.assertValidBranchName(repoPath, targetBranch);

		const currentBranch = await this.currentBranch(repoPath);
		const localExists = await this.localBranchExists(repoPath, targetBranch);
		const remoteExists = localExists ? false : await this.remoteBranchExists(repoPath, targetBranch);
		return {
			targetBranch,
			currentBranch,
			localExists,
			remoteExists,
		};
	}

	async suggestNewBranchName(branchName: string): Promise<string> {
		const repoPath = await this.getRepoRoot();
		const normalizedBranch = normalizeBranchName(branchName || this.getSettings().defaultBranch || DEFAULT_BRANCH);
		const { baseName, startNumber } = splitBranchSuggestionBase(normalizedBranch);

		for (let index = startNumber; index < startNumber + 50; index += 1) {
			const candidate = `${baseName}-${index}`;
			await this.assertValidBranchName(repoPath, candidate);
			if (!await this.localBranchExists(repoPath, candidate) && !await this.remoteBranchExists(repoPath, candidate)) {
				return candidate;
			}
		}

		const fallback = `${baseName}-${Date.now()}`;
		await this.assertValidBranchName(repoPath, fallback);
		return fallback;
	}

	private async checkoutPushBranch(repoPath: string, commands: GitCommandResult[], branchName: string): Promise<string> {
		const targetBranch = normalizeBranchName(branchName || this.getSettings().defaultBranch || DEFAULT_BRANCH);
		await this.assertValidBranchName(repoPath, targetBranch);

		const currentBranch = await this.currentBranch(repoPath);
		if (currentBranch === targetBranch) {
			return targetBranch;
		}

		if (await this.localBranchExists(repoPath, targetBranch)) {
			commands.push(await this.runGit(["switch", "--", targetBranch], repoPath));
			return targetBranch;
		}

		if (await this.remoteBranchExists(repoPath, targetBranch)) {
			throw new Error(
				`Branch origin/${targetBranch} already exists, but there is no local ${targetBranch} branch. ` +
				"Choose a new branch name, or check out that branch outside Easy Push.",
			);
		}

		commands.push(await this.runGit(["switch", "-c", targetBranch], repoPath));
		return targetBranch;
	}

	private async assertValidBranchName(repoPath: string, branchName: string) {
		if (branchName.startsWith("-") || branchName === "HEAD") throw new Error("Enter a valid Git branch name.");
		await this.runGit(["check-ref-format", `refs/heads/${branchName}`], repoPath);
	}

	private async localBranchExists(repoPath: string, branchName: string): Promise<boolean> {
		try {
			await this.runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], repoPath);
			return true;
		} catch {
			return false;
		}
	}

	private async remoteBranchExists(repoPath: string, branchName: string): Promise<boolean> {
		if (!await this.originRemoteUrl(repoPath)) {
			return false;
		}

		const result = await this.runGitWithExitCodes(["ls-remote", "--exit-code", "--heads", "origin", branchName], repoPath, [0, 2]);
		return result.code === 0;
	}

	private async push(repoPath: string, branchName: string): Promise<GitCommandResult> {
		const branch = normalizeBranchName(branchName || await this.currentBranch(repoPath) || this.getSettings().defaultBranch);
		return this.git(["push", "-u", "origin", branch], repoPath);
	}

	private async pullRebase(repoPath: string): Promise<GitCommandResult> {
		return this.git(["pull", "--rebase", "--autostash"], repoPath);
	}

	private async pushAfterOptionalRebase(
		repoPath: string,
		commands: GitCommandResult[],
		pullBeforePush: boolean,
		syncBefore: SyncStatus,
		branchName: string,
	) {
		if (pullBeforePush && syncBefore.hasUpstream && syncBefore.behind > 0) {
			commands.push(await this.pullRebase(repoPath));
		}

		try {
			commands.push(await this.push(repoPath, branchName));
			return;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!pullBeforePush || !await this.hasUpstream(repoPath) || !isNonFastForwardPushError(message)) {
				throw error;
			}
		}

		commands.push(await this.pullRebase(repoPath));
		commands.push(await this.push(repoPath, branchName));
	}

	private async getSyncStatusForRepo(repoPath: string): Promise<SyncStatus> {
		const branch = await this.currentBranch(repoPath) || normalizeBranchName(this.getSettings().defaultBranch);
		const upstream = await this.upstreamBranch(repoPath);
		if (!upstream) {
			return {
				ahead: 0,
				behind: 0,
				branch,
				upstream: "",
				hasUpstream: false,
			};
		}

		try {
			const result = await this.runGit(["rev-list", "--left-right", "--count", "HEAD...@{u}"], repoPath);
			const [aheadText, behindText] = result.stdout.trim().split(/\s+/);
			return {
				ahead: Number.parseInt(aheadText ?? "0", 10) || 0,
				behind: Number.parseInt(behindText ?? "0", 10) || 0,
				branch,
				upstream,
				hasUpstream: true,
			};
		} catch {
			return {
				ahead: 0,
				behind: 0,
				branch,
				upstream,
				hasUpstream: true,
			};
		}
	}

	private async upstreamBranch(repoPath: string): Promise<string> {
		try {
			const result = await this.runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], repoPath);
			return result.stdout.trim();
		} catch {
			return "";
		}
	}

	private async headCommitHash(repoPath: string): Promise<string> {
		try {
			const result = await this.runGit(["rev-parse", "--short", "HEAD"], repoPath);
			return result.stdout.trim();
		} catch {
			return "";
		}
	}

	private async executeWithLockRecovery<T>(gitBinary: string, cwd: string, command: () => Promise<T>): Promise<T> {
		return withIndexLockRetry(command, async () => {
			// Ask Git for the actual index location: .git may be a file in worktrees.
			const result = await execGitFile(gitBinary, ["rev-parse", "--absolute-git-dir"], cwd, 5000);
			return this.recoverLock(path.join(parseGitAbsolutePath(result.stdout), "index.lock"));
		}, this.onWaiting);
	}

	private async runGit(args: string[], cwd: string): Promise<GitCommandResult> {
		const settings = this.getSettings();
		const gitBinary = settings.gitBinaryPath || "git";
		try {
			const result = await this.executeWithLockRecovery(gitBinary, cwd, () => execGitFile(gitBinary, args, cwd, gitTimeoutMs(args)));
			return {
				command: `${gitBinary} ${args.join(" ")}`,
				stdout: result.stdout,
				stderr: result.stderr,
			};
		} catch (error) {
			if (error instanceof GitBusyError) throw error;
			const failed = error as {
				code?: string;
				killed?: boolean;
				message?: string;
				signal?: string;
				stdout?: string;
				stderr?: string;
			};
			if (failed.code === "ENOENT" && !path.isAbsolute(gitBinary)) {
				for (const fallback of COMMON_GIT_PATHS) {
					try {
						await fs.access(fallback);
						const result = await this.executeWithLockRecovery(fallback, cwd, () => execGitFile(fallback, args, cwd, gitTimeoutMs(args)));
						return {
							command: `${fallback} ${args.join(" ")}`,
							stdout: result.stdout,
							stderr: result.stderr,
						};
					} catch (fallbackError) {
						const fallbackFailure = fallbackError as { code?: string };
						if (fallbackFailure.code !== "ENOENT") {
							throw fallbackError;
						}
					}
				}
			}

			if (failed.killed || failed.signal === "SIGTERM") {
				const command = args[0] ? `git ${args[0]}` : "Git";
				throw new Error(`${command} did not finish within ${NETWORK_GIT_TIMEOUT_MS / 1000} seconds.`);
			}

			const message = failed.stderr || failed.stdout || failed.message || "Git command failed.";
			throw new Error(message.trim());
		}
	}

	private async runGitWithExitCodes(args: string[], cwd: string, successExitCodes: number[]): Promise<GitCommandExitResult> {
		const settings = this.getSettings();
		const gitBinary = settings.gitBinaryPath || "git";
		try {
			const result = await this.executeWithLockRecovery(gitBinary, cwd, () => execGitFileWithExitCodes(gitBinary, args, cwd, gitTimeoutMs(args), successExitCodes));
			return {
				code: result.code,
				command: `${gitBinary} ${args.join(" ")}`,
				stdout: result.stdout,
				stderr: result.stderr,
			};
		} catch (error) {
			if (error instanceof GitBusyError) throw error;
			const failed = error as {
				code?: number | string;
				killed?: boolean;
				message?: string;
				signal?: string;
				stdout?: string;
				stderr?: string;
			};
			if (failed.code === "ENOENT" && !path.isAbsolute(gitBinary)) {
				for (const fallback of COMMON_GIT_PATHS) {
					try {
						await fs.access(fallback);
						const result = await this.executeWithLockRecovery(fallback, cwd, () => execGitFileWithExitCodes(fallback, args, cwd, gitTimeoutMs(args), successExitCodes));
						return {
							code: result.code,
							command: `${fallback} ${args.join(" ")}`,
							stdout: result.stdout,
							stderr: result.stderr,
						};
					} catch (fallbackError) {
						const fallbackFailure = fallbackError as { code?: number | string };
						if (fallbackFailure.code !== "ENOENT") {
							throw fallbackError;
						}
					}
				}
			}

			if (failed.killed || failed.signal === "SIGTERM") {
				const command = args[0] ? `git ${args[0]}` : "Git";
				throw new Error(`${command} did not finish within ${NETWORK_GIT_TIMEOUT_MS / 1000} seconds.`);
			}

			const message = failed.stderr || failed.stdout || failed.message || "Git command failed.";
			throw new Error(message.trim());
		}
	}

	private async runGitWithStdin(args: string[], cwd: string, input: string, commandSuffix = ""): Promise<GitCommandResult> {
		const settings = this.getSettings();
		const gitBinary = settings.gitBinaryPath || "git";
		try {
			const result = await this.executeWithLockRecovery(gitBinary, cwd, () => execGitFileWithStdin(gitBinary, args, cwd, gitTimeoutMs(args), input));
			return {
				command: `${gitBinary} ${args.join(" ")}${commandSuffix}`,
				stdout: result.stdout,
				stderr: result.stderr,
			};
		} catch (error) {
			if (error instanceof GitBusyError) throw error;
			const failed = error as {
				code?: string;
				killed?: boolean;
				message?: string;
				signal?: string;
				stdout?: string;
				stderr?: string;
			};
			if (failed.code === "ENOENT" && !path.isAbsolute(gitBinary)) {
				for (const fallback of COMMON_GIT_PATHS) {
					try {
						await fs.access(fallback);
						const result = await this.executeWithLockRecovery(fallback, cwd, () => execGitFileWithStdin(fallback, args, cwd, gitTimeoutMs(args), input));
						return {
							command: `${fallback} ${args.join(" ")}${commandSuffix}`,
							stdout: result.stdout,
							stderr: result.stderr,
						};
					} catch (fallbackError) {
						const fallbackFailure = fallbackError as { code?: string };
						if (fallbackFailure.code !== "ENOENT") {
							throw fallbackError;
						}
					}
				}
			}

			if (failed.killed || failed.signal === "SIGTERM") {
				const command = args[0] ? `git ${args[0]}` : "Git";
				throw new Error(`${command} did not finish within ${NETWORK_GIT_TIMEOUT_MS / 1000} seconds.`);
			}

			const message = failed.stderr || failed.stdout || failed.message || "Git command failed.";
			throw new Error(message.trim());
		}
	}
}

async function assertLocalFolderPath(repoPath: string) {
	let stat;
	try {
		stat = await fs.stat(repoPath);
	} catch {
		throw new Error(`Repo path does not exist: ${repoPath}`);
	}

	if (!stat.isDirectory()) {
		throw new Error(`Repo path is not a folder: ${repoPath}`);
	}
}

function parseGitAbsolutePath(stdout: string): string {
	const absolutePath = stdout.replace(/\r?\n$/, "");
	if (!path.isAbsolute(absolutePath)) throw new Error("Git did not return an absolute repository path.");
	return absolutePath;
}

function isRemoteRepoPath(repoPath: string): boolean {
	return /^(https?:\/\/|ssh:\/\/|git@)/i.test(repoPath);
}

async function execGitFile(gitBinary: string, args: string[], cwd: string, timeout: number) {
	return execFileAsync(gitBinary, args, {
		cwd,
		env: gitEnvironment(),
		maxBuffer: 1024 * 1024 * 10,
		timeout,
	});
}

function execGitFileWithExitCodes(
	gitBinary: string,
	args: string[],
	cwd: string,
	timeout: number,
	successExitCodes: number[],
): Promise<{ stdout: string; stderr: string; code: number }> {
	return new Promise((resolve, reject) => {
		const child = spawn(gitBinary, args, {
			cwd,
			env: gitEnvironment(),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timer: number | undefined;

		const finish = (result: { stdout: string; stderr: string; code: number }) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				window.clearTimeout(timer);
			}
			resolve(result);
		};

		const fail = (error: Error & { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				window.clearTimeout(timer);
			}
			error.stdout = stdout;
			error.stderr = stderr;
			reject(error);
		};

		if (timeout > 0) {
			timer = window.setTimeout(() => {
				child.kill();
				const error = new Error(`${args[0] ? `git ${args[0]}` : "Git"} timed out.`) as Error & {
					killed?: boolean;
					signal?: string;
				};
				error.killed = true;
				error.signal = "SIGTERM";
				fail(error);
			}, timeout);
		}

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (error) => fail(error));
		child.on("close", (code) => {
			if (settled) {
				return;
			}
			const exitCode = code ?? 0;
			if (successExitCodes.includes(exitCode)) {
				finish({ stdout, stderr, code: exitCode });
				return;
			}

			const error = new Error(stderr.trim() || `Git command failed with exit code ${exitCode}.`) as Error & { code?: number };
			error.code = exitCode;
			fail(error);
		});
	});
}

function execGitFileWithStdin(
	gitBinary: string,
	args: string[],
	cwd: string,
	timeout: number,
	input: string,
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(gitBinary, args, {
			cwd,
			env: gitEnvironment(),
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timer: number | undefined;

		const finish = (result: { stdout: string; stderr: string }) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				window.clearTimeout(timer);
			}
			resolve(result);
		};

		const fail = (error: Error & { killed?: boolean; signal?: string; stdout?: string; stderr?: string }) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				window.clearTimeout(timer);
			}
			error.stdout = stdout;
			error.stderr = stderr;
			reject(error);
		};

		if (timeout > 0) {
			timer = window.setTimeout(() => {
				child.kill();
				const error = new Error(`${args[0] ? `git ${args[0]}` : "Git"} timed out.`) as Error & {
					killed?: boolean;
					signal?: string;
				};
				error.killed = true;
				error.signal = "SIGTERM";
				fail(error);
			}, timeout);
		}

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.stdin?.on("error", () => undefined);
		child.stdin?.end(input);
		child.on("error", (error) => fail(error));
		child.on("close", (code) => {
			if (settled) {
				return;
			}
			if (code === 0) {
				finish({ stdout, stderr });
				return;
			}

			fail(new Error(stderr.trim() || `Git command failed with exit code ${code}.`));
		});
	});
}

function gitTimeoutMs(args: string[]): number {
	return args[0] === "pull" || args[0] === "push" || args[0] === "ls-remote" ? NETWORK_GIT_TIMEOUT_MS : 0;
}

function shouldUsePathspecStdin(files: string[]): boolean {
	if (files.length >= PATHSPEC_STDIN_FILE_COUNT) {
		return true;
	}

	let argLength = 0;
	for (const file of files) {
		argLength += file.length + 1;
		if (argLength >= PATHSPEC_STDIN_ARG_LENGTH) {
			return true;
		}
	}

	return false;
}

function gitStreamBudgetMs(args: string[]): number {
	return args[0] === "pull" || args[0] === "push" ? NETWORK_GIT_TIMEOUT_MS : LOCAL_GIT_STREAM_BUDGET_MS;
}

function collectGitEntries(gitBinary: string, args: string[], cwd: string, limit: number, budgetMs: number): Promise<GitEntriesResult> {
	if (limit <= 0) {
		return Promise.resolve({ entries: [], limited: true });
	}

	return new Promise((resolve, reject) => {
		const child = spawn(gitBinary, args, {
			cwd,
			env: gitEnvironment(),
			stdio: ["ignore", "pipe", "pipe"],
		});
		const entries: string[] = [];
		let buffer = "";
		let stderr = "";
		let limited = false;
		let settled = false;
		let timer: number | undefined;

		const finish = (result: GitEntriesResult) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				window.clearTimeout(timer);
			}
			resolve(result);
		};

		const fail = (error: Error) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				window.clearTimeout(timer);
			}
			reject(error);
		};

		if (budgetMs > 0) {
			timer = window.setTimeout(() => {
				limited = true;
				child.kill();
				finish({ entries, limited: true });
			}, budgetMs);
		}

		child.stdout?.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			let separatorIndex = buffer.indexOf("\0");
			while (separatorIndex !== -1) {
				const entry = buffer.slice(0, separatorIndex);
				buffer = buffer.slice(separatorIndex + 1);
				if (entry) {
					entries.push(entry);
				}
				if (entries.length >= limit) {
					limited = true;
					child.kill();
					finish({ entries, limited: true });
					return;
				}
				separatorIndex = buffer.indexOf("\0");
			}
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});

		child.on("error", (error) => fail(error));
		child.on("close", (code) => {
			if (settled) {
				return;
			}
			if (buffer) {
				entries.push(buffer);
			}
			if (code === 0 || limited) {
				finish({ entries, limited });
				return;
			}

			fail(new Error(stderr.trim() || `Git command failed with exit code ${code}.`));
		});
	});
}

function collectGitEntriesFromStdin(
	gitBinary: string,
	args: string[],
	cwd: string,
	inputEntries: string[],
	limit: number,
	budgetMs: number,
	successExitCodes: number[],
): Promise<GitEntriesResult> {
	if (limit <= 0 || inputEntries.length === 0) {
		return Promise.resolve({ entries: [], limited: limit <= 0 });
	}

	return new Promise((resolve, reject) => {
		const child = spawn(gitBinary, args, {
			cwd,
			env: gitEnvironment(),
			stdio: ["pipe", "pipe", "pipe"],
		});
		const entries: string[] = [];
		let buffer = "";
		let stderr = "";
		let limited = false;
		let settled = false;
		let timer: number | undefined;

		const finish = (result: GitEntriesResult) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				window.clearTimeout(timer);
			}
			resolve(result);
		};

		const fail = (error: Error) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				window.clearTimeout(timer);
			}
			reject(error);
		};

		if (budgetMs > 0) {
			timer = window.setTimeout(() => {
				limited = true;
				child.kill();
				finish({ entries, limited: true });
			}, budgetMs);
		}

		child.stdout?.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			let separatorIndex = buffer.indexOf("\0");
			while (separatorIndex !== -1) {
				const entry = buffer.slice(0, separatorIndex);
				buffer = buffer.slice(separatorIndex + 1);
				if (entry) {
					entries.push(entry);
				}
				if (entries.length >= limit) {
					limited = true;
					child.kill();
					finish({ entries, limited: true });
					return;
				}
				separatorIndex = buffer.indexOf("\0");
			}
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});

		child.stdin?.on("error", () => undefined);
		child.stdin?.end(`${inputEntries.join("\0")}\0`);

		child.on("error", (error) => fail(error));
		child.on("close", (code) => {
			if (settled) {
				return;
			}
			if (buffer) {
				entries.push(buffer);
			}
			if (successExitCodes.includes(code ?? -1) || limited) {
				finish({ entries, limited });
				return;
			}

			fail(new Error(stderr.trim() || `Git command failed with exit code ${code}.`));
		});
	});
}

function parseNameStatusEntries(entries: string[], limit: number): ChangeEntry[] {
	const parsed: ChangeEntry[] = [];
	for (let index = 0; index < entries.length && parsed.length < limit;) {
		const status = entries[index++] ?? "";
		if (!status) {
			continue;
		}

		let filePath = entries[index++] ?? "";
		if (status.startsWith("R") || status.startsWith("C")) {
			filePath = entries[index++] ?? filePath;
		}

		if (!filePath) {
			continue;
		}

		parsed.push({
			filePath: normalizeRepoPath(unquotePorcelainPath(filePath)),
			statusText: stagedStatusLabel(status),
			exists: !status.startsWith("D"),
		});
	}

	return parsed;
}

function stagedStatusLabel(status: string): string {
	if (status.startsWith("A")) {
		return "Added";
	}
	if (status.startsWith("D")) {
		return "Deleted";
	}
	if (status.startsWith("R")) {
		return "Renamed";
	}
	if (status.startsWith("C")) {
		return "Copied";
	}

	return "Staged";
}

function isGitTimeoutError(message: string): boolean {
	return /timed?\s*out|SIGTERM|did not finish/i.test(message);
}

function isNonFastForwardPushError(message: string): boolean {
	return /non-fast-forward|fetch first|failed to push some refs|rejected/i.test(message);
}

export default class EasyPushPlugin extends Plugin {
	settings: EasyPushSettings = { ...DEFAULT_SETTINGS };
	readonly git = new GitService(
			() => this.settings, () => getVaultBasePath(this.app),
			(lockPath) => this.recoverIndexLock(lockPath),
			() => {
				this.setOperationStatus("Waiting for Git to finish...");
				this.progressNotice?.setMessage("Easy Push: Waiting for Git to finish...");
			},
			() => this.app.vault.configDir,
		);

	private get view(): EasyPushView | undefined {
		for (const { view } of this.app.workspace.getLeavesOfType(VIEW_TYPE_EASY_PUSH)) {
			if (view instanceof EasyPushView) return view;
		}
	}
	private operationInProgress = false;
	operationMessage = "";
	get isBusy(): boolean { return this.operationInProgress; }
	private setOperationStatus(message: string) {
		this.operationMessage = message;
		this.view?.setStatusMessage(message);
		this.view?.updateActivity();
	}
	private progressNotice?: Notice;
	private fileStatus = new Map<string, PushState>();
	private refreshTimer?: number;
	private explorerRefreshTimer?: number;
	private fileExplorerObserver?: MutationObserver;
	private fileExplorerObserverTarget?: HTMLElement;

	async onload() {
		await this.loadSettings();
		this.registerView(VIEW_TYPE_EASY_PUSH, (leaf) => new EasyPushView(leaf, this));

		this.addRibbonIcon("upload-cloud", "Easy Push", () => this.activateView());

		this.addCommand({
			id: "push-current-file",
			name: "Push current file",
			callback: () => this.pushCurrentFile(),
		});

		this.addCommand({
			id: "push-selected-files",
			name: "Push selected files",
			callback: () => this.pushSelectedFiles(),
		});

		this.addCommand({
			id: "push-all-changed-files",
			name: "Push all changed files",
			callback: () => this.pushAllUnpushedFiles(),
		});

		this.addCommand({
			id: "setup",
			name: "Set up",
			callback: () => this.setupPushing(),
		});

		this.addSettingTab(new EasyPushSettingTab(this.app, this));

		this.registerEvent(this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => {
			if (file instanceof TFile) {
				menu.addItem((item) => {
					item
						.setTitle("Easy Push")
						.setIcon("upload-cloud")
						.onClick(() => this.pushVaultFile(file));
				});
			}
		}));

		this.registerEvent(this.app.vault.on("create", () => this.scheduleStatusRefresh()));
		this.registerEvent(this.app.vault.on("modify", () => this.scheduleStatusRefresh()));
		this.registerEvent(this.app.vault.on("delete", () => this.scheduleStatusRefresh()));
		this.registerEvent(this.app.vault.on("rename", () => this.scheduleStatusRefresh()));
		this.registerEvent(this.app.workspace.on("layout-change", () => {
			this.setupFileExplorerObserver();
			this.scheduleFileExplorerStatusRefresh(100);
		}));
		this.app.workspace.onLayoutReady(() => {
			void this.ensureRightSidebarIcon();
			this.setupFileExplorerObserver();
			this.scheduleStatusRefresh(250);
		});
	}

	onunload() {
		if (this.refreshTimer) {
			window.clearTimeout(this.refreshTimer);
		}
		if (this.explorerRefreshTimer) {
			window.clearTimeout(this.explorerRefreshTimer);
		}
		this.fileExplorerObserver?.disconnect();
		this.clearFileExplorerDecorations();
	}

	async activateView() {
		const leaf = await this.ensureRightSidebarIcon({ active: true, reveal: true });
		if (leaf) {
			await this.app.workspace.revealLeaf(leaf);
		}
	}

	private async ensureRightSidebarIcon(options: { active?: boolean; reveal?: boolean } = {}): Promise<WorkspaceLeaf | null> {
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_EASY_PUSH);
		const existingLeaf = leaves[0];
		if (existingLeaf) {
			for (const duplicateLeaf of leaves.slice(1)) {
				duplicateLeaf.detach();
			}
			return existingLeaf;
		}

		if (typeof this.app.workspace.ensureSideLeaf === "function") {
			return this.app.workspace.ensureSideLeaf(VIEW_TYPE_EASY_PUSH, "right", {
				active: options.active ?? false,
				reveal: options.reveal ?? false,
			});
		}

		const leaf = this.app.workspace.getRightLeaf(false);
		if (!leaf) {
			return null;
		}

		await leaf.setViewState({ type: VIEW_TYPE_EASY_PUSH, active: options.active ?? false });
		return leaf;
	}

	async loadSettings() {
		const savedSettings: unknown = await this.loadData();
		let data: Record<string, unknown> = {};
		if (savedSettings && typeof savedSettings === "object") {
			data = { ...savedSettings };
			if (typeof data.publishFolderPath === "string" && typeof data.pushFolderPath !== "string") {
				data.pushFolderPath = data.publishFolderPath;
			}
			if (typeof data.pullBeforePublish === "boolean" && typeof data.pullBeforePush !== "boolean") {
				data.pullBeforePush = data.pullBeforePublish;
			}
			delete data.setupRemoteUrl;
			delete data.publishFolderPath;
			delete data.pullBeforePublish;
		}
		this.settings = { ...DEFAULT_SETTINGS, ...data };
	}

	async saveSettings() {
		await this.saveData(this.settings);
		await this.refreshPushState();
	}

	async pushCurrentFile() {
		if (this.operationInProgress) {
			new Notice("Easy Push: A Git operation is already in progress.");
			return;
		}
		const file = this.getActiveFile();
		if (!file) {
			new Notice("Easy Push: No active file.");
			return;
		}

		if (!await this.ensureRepositoryReady()) {
			return;
		}

		const repoPath = await this.vaultPathToRepoPath(file.path);
		if (!repoPath) {
			new Notice("Easy Push: Active file is outside the configured repository.");
			return;
		}

		const branchName = await this.getPushDialogBranchName();
		const confirmation = await this.confirmPush({
			title: "Push current file?",
			files: [repoPath],
			commitMessage: this.settings.commitMessage,
			branchName,
			pullBeforePush: this.settings.pullBeforePush,
		});
		if (!confirmation) {
			return;
		}

		const resolvedBranchName = await this.resolvePushBranchName(confirmation.branchName);
		if (!resolvedBranchName) {
			return;
		}

		await this.runPush(() =>
			this.git.pushFiles([repoPath], confirmation.commitMessage, resolvedBranchName, confirmation.pullBeforePush),
		);
	}

	async pushVaultFile(file: TFile) {
		if (this.operationInProgress) {
			new Notice("Easy Push: A Git operation is already in progress.");
			return;
		}
		if (!await this.ensureRepositoryReady()) {
			return;
		}

		const repoPath = await this.vaultPathToRepoPath(file.path);
		if (!repoPath) {
			new Notice("Easy Push: File is outside the configured push scope.");
			return;
		}

		const branchName = await this.getPushDialogBranchName();
		const confirmation = await this.confirmPush({
			title: "Push this file?",
			files: [repoPath],
			commitMessage: this.settings.commitMessage,
			branchName,
			pullBeforePush: this.settings.pullBeforePush,
		});
		if (!confirmation) {
			return;
		}

		const resolvedBranchName = await this.resolvePushBranchName(confirmation.branchName);
		if (!resolvedBranchName) {
			return;
		}

		await this.runPush(() =>
			this.git.pushFiles([repoPath], confirmation.commitMessage, resolvedBranchName, confirmation.pullBeforePush),
		);
	}

	async openVaultFile(vaultPath: string) {
		const file = this.app.vault.getAbstractFileByPath(vaultPath);
		if (!(file instanceof TFile)) {
			new Notice("Easy Push: File is not available in the vault.");
			return;
		}

		await this.app.workspace.getLeaf(false).openFile(file);
	}

	async pushSelectedFiles() {
		if (this.operationInProgress) {
			new Notice("Easy Push: A Git operation is already in progress.");
			return;
		}
		const selectedFiles = this.view?.getSelectedFiles() ?? [];
		if (selectedFiles.length === 0) {
			new Notice("Easy Push: No changed files selected.");
			return;
		}

		if (!await this.ensureRepositoryReady()) {
			return;
		}

		const branchName = await this.getPushDialogBranchName();
		const confirmation = await this.confirmPush({
			title: "Push selected files?",
			files: selectedFiles,
			commitMessage: this.settings.commitMessage,
			branchName,
			pullBeforePush: this.settings.pullBeforePush,
		});
		if (!confirmation) {
			return;
		}

		const resolvedBranchName = await this.resolvePushBranchName(confirmation.branchName);
		if (!resolvedBranchName) {
			return;
		}

		await this.runPush(() =>
			this.git.pushFiles(selectedFiles, confirmation.commitMessage, resolvedBranchName, confirmation.pullBeforePush),
		);
	}

	async pushAllUnpushedFiles() {
		if (this.operationInProgress) {
			new Notice("Easy Push: A Git operation is already in progress.");
			return;
		}
		if (!await this.ensureRepositoryReady()) {
			return;
		}

		let changedResult: PushFilesResult;
		let syncStatus: SyncStatus;
		try {
			changedResult = await this.git.getPushFiles("changed", NO_GIT_ENTRY_LIMIT);
			syncStatus = await this.git.getSyncStatus();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			new Notice(`Easy Push failed: ${message}`, 10000);
			return;
		}

		const changedFiles = changedResult.files.map((file) => file.repoPath);
		if (changedFiles.length === 0) {
			if (syncStatus.ahead > 0) {
				if (!await this.confirmPushPending(syncStatus)) {
					return;
				}
				await this.runPush(() => this.git.pushPendingCommits());
				return;
			}

			new Notice("Easy Push: No changes ready to push or pending commits.");
			return;
		}

		const branchName = syncStatus.branch || await this.getPushDialogBranchName();
		const confirmation = await this.confirmPush({
			title: "Push all changed files?",
			files: changedFiles,
			commitMessage: this.settings.commitMessage,
			branchName,
			pullBeforePush: this.settings.pullBeforePush,
			limited: changedResult.limited,
			pendingCommits: syncStatus.ahead,
		});
		if (!confirmation) {
			return;
		}

		const resolvedBranchName = await this.resolvePushBranchName(confirmation.branchName);
		if (!resolvedBranchName) {
			return;
		}

		await this.runPush(() => this.git.pushFiles(changedFiles, confirmation.commitMessage, resolvedBranchName, confirmation.pullBeforePush));
	}

	async setupPushing(status?: RepositorySetupStatus): Promise<boolean> {
		if (this.operationInProgress) {
			new Notice("Easy Push: A Git operation is already in progress.");
			return false;
		}
		let setupStatus = status;
		try {
			setupStatus = setupStatus ?? await this.git.getRepoSetupStatus();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			new Notice(`Easy Push setup failed: ${message}`, 10000);
			return false;
		}

		const setup = await this.requestRepositorySetup(setupStatus);
		if (!setup) {
			return false;
		}

		if (this.operationInProgress) {
			new Notice("Easy Push: A Git operation is already in progress.");
			return false;
		}
		this.operationInProgress = true;
		try {
			await this.git.setupRepository(setup);
			this.settings.defaultBranch = normalizeBranchName(setup.branch);
			await this.saveData(this.settings);
			new Notice("Easy Push: Setup saved.");
			await this.refreshPushState();
			return true;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			new Notice(`Easy Push setup failed: ${message}`, 10000);
			return false;
		} finally {
			this.operationInProgress = false;
		}
	}

	private async confirmPush(options: PushConfirmationOptions): Promise<PushConfirmationResult | null> {
		return new Promise((resolve) => {
			new PushConfirmModal(this.app, {
				...options,
				previewFile: (filePath) => new ChangePreviewModal(this.app, this.git, { repoPath: filePath, displayPath: filePath }).open(),
				timestampCommitMessage: this.settings.commitMessageMode === "timestamp",
				dateFormat: this.settings.dateFormat,
				commitMessage: this.settings.commitMessageMode === "timestamp"
					? formatBackupCommitMessage(new Date(), this.settings.dateFormat) : this.settings.commitMessage,
			}, resolve).open();
		});
	}

	private async getPushDialogBranchName(): Promise<string> {
		try {
			return await this.git.getCurrentBranch(this.settings.defaultBranch);
		} catch {
			return normalizeBranchName(this.settings.defaultBranch || DEFAULT_BRANCH);
		}
	}

	private async resolvePushBranchName(branchName: string): Promise<string | null> {
		try {
			const status = await this.git.getPushBranchStatus(branchName);
			const defaultBranch = normalizeBranchName(this.settings.defaultBranch || DEFAULT_BRANCH);

			if (status.remoteExists) {
				const suggestedBranchName = await this.git.suggestNewBranchName(status.targetBranch);
				const selectedBranchName = await this.confirmBranchChoice({
					title: "Branch exists on GitHub",
					message: `The branch already exists on GitHub, but this vault does not have it locally. Easy Push will not fetch, merge, or attach remote branches automatically.`,
					details: [
						{ label: "Branch entered", value: status.targetBranch, branch: true },
						{ label: "Recommended new branch", value: suggestedBranchName, branch: true },
					],
					branchName: status.targetBranch,
					suggestedBranchName,
					allowContinue: false,
				});
				return selectedBranchName ? this.resolvePushBranchName(selectedBranchName) : null;
			}

			if (
				status.localExists &&
				status.targetBranch !== defaultBranch
			) {
				const suggestedBranchName = await this.git.suggestNewBranchName(status.targetBranch);
				const selectedBranchName = await this.confirmBranchChoice({
					title: "Branch already exists",
					message: "That local branch already exists. Continuing it reuses the same branch. If you already merged it on GitHub, a fresh branch is usually clearer for the next change.",
					details: [
						{ label: "Current branch", value: status.currentBranch || "unknown", branch: true },
						{ label: "Existing branch", value: status.targetBranch, branch: true },
						{ label: "Recommended new branch", value: suggestedBranchName, branch: true },
					],
					branchName: status.targetBranch,
					suggestedBranchName,
					allowContinue: true,
				});
				return selectedBranchName === status.targetBranch
					? selectedBranchName
					: selectedBranchName ? this.resolvePushBranchName(selectedBranchName) : null;
			}

			return status.targetBranch;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			new Notice(`Easy Push branch check failed: ${message}`, 10000);
			return null;
		}
	}

	private async confirmBranchChoice(options: BranchChoiceOptions): Promise<string | null> {
		return new Promise((resolve) => {
			new BranchChoiceModal(this.app, options, resolve).open();
		});
	}

	private async confirmPushPending(syncStatus: SyncStatus): Promise<boolean> {
		return new Promise((resolve) => {
			new PushPendingModal(this.app, syncStatus, resolve).open();
		});
	}

	private async ensureRepositoryReady(): Promise<boolean> {
		let status: RepositorySetupStatus;
		try {
			status = await this.git.getRepoSetupStatus();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			new Notice(`Easy Push setup failed: ${message}`, 10000);
			return false;
		}

		if (status.ready) {
			return true;
		}

		return this.setupPushing(status);
	}

	private async requestRepositorySetup(status: RepositorySetupStatus): Promise<RepositorySetupOptions | null> {
		const defaults = {
			remoteUrl: status.remoteUrl ?? "",
			branch: status.branch || this.settings.defaultBranch || DEFAULT_BRANCH,
		};

		return new Promise((resolve) => {
			new RepositorySetupModal(this.app, status, defaults, resolve).open();
		});
	}

	private async recoverIndexLock(lockPath: string): Promise<boolean> {
		const inspection = await inspectIndexLock(lockPath);
		this.progressNotice?.setMessage("Easy Push: Push paused. Review the Git lock to continue.");
		this.setOperationStatus("Push paused: Git lock needs attention.");
		const retry = await new Promise<boolean>((resolve) => new GitLockModal(this.app, inspection, resolve).open());
		if (retry) {
			this.progressNotice?.setMessage("Easy Push: Continuing push...");
			this.setOperationStatus("Continuing push...");
		}
		return retry;
	}

	private async runPush(action: () => Promise<PushResult>) {
		if (this.operationInProgress) {
			new Notice("Easy Push: A Git operation is already in progress.");
			return;
		}
		this.operationInProgress = true;
		const progress = this.progressNotice = new Notice("Easy Push: Pushing...", 0);
		try {
			this.setOperationStatus("Pushing...");
			const result = await action();
			this.settings.lastSuccessfulPush = new Date().toISOString();
			try {
				await this.saveData(this.settings);
			} catch {
				new Notice("Easy Push: Push succeeded, but the last-push time could not be saved.");
			}
			try {
				await this.refreshPushState();
			} catch {
				new Notice("Easy Push: Push succeeded. Refresh the file list to update its status.");
			}
			const summary = pushResultSummary(result);
			this.setOperationStatus(summary);
			new Notice(`Easy Push: ${summary}`, 15000);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			try {
				await this.refreshPushState();
			} catch {
				this.view?.setStatusMessage("Push failed");
			}
			this.setOperationStatus(error instanceof GitBusyError ? "Push paused: Git is busy. Retry when ready." : "Push failed. Your local changes are preserved.");
			new Notice(`Easy Push: ${message}`, 15000);
		} finally {
			progress.hide();
			this.progressNotice = undefined;
			this.operationInProgress = false;
			this.operationMessage = "";
			this.view?.updateActivity();
		}
	}

	private async refreshPushState() {
		const view = this.view;
		if (view?.isMounted()) {
			await view.refresh();
			return;
		}

		await this.refreshFileStatus();
	}

	async refreshFileStatus(files?: PushFile[]) {
		try {
			this.fileStatus.clear();
			const pushFiles = files ?? [];
			for (const file of pushFiles) {
				this.fileStatus.set(file.vaultPath, file.state);
			}

			const visibleStatuses = await this.getVisibleFileExplorerStatuses();
			for (const [vaultPath, state] of visibleStatuses) {
				this.fileStatus.set(vaultPath, state);
			}

			this.decorateFileExplorer();
		} catch {
			this.fileStatus.clear();
			this.clearFileExplorerDecorations();
		}
	}

	scheduleStatusRefresh(delay = 750) {
		if (this.refreshTimer) {
			window.clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = window.setTimeout(() => {
			this.refreshTimer = undefined;
			void this.refreshPushState();
		}, delay);
	}

	scheduleFileExplorerStatusRefresh(delay = 100) {
		if (this.explorerRefreshTimer) {
			window.clearTimeout(this.explorerRefreshTimer);
		}
		this.explorerRefreshTimer = window.setTimeout(() => {
			this.explorerRefreshTimer = undefined;
			void this.refreshFileStatus(this.view?.getCurrentFiles());
		}, delay);
	}

	private setupFileExplorerObserver() {
		const target = document.querySelector<HTMLElement>(".workspace-leaf-content[data-type='file-explorer']");
		if (!target) {
			this.fileExplorerObserver?.disconnect();
			this.fileExplorerObserver = undefined;
			this.fileExplorerObserverTarget = undefined;
			return;
		}

		if (target === this.fileExplorerObserverTarget) {
			return;
		}

		this.fileExplorerObserver?.disconnect();
		this.fileExplorerObserverTarget = target;
		this.fileExplorerObserver = new MutationObserver((mutations) => {
			if (fileExplorerMutationNeedsRefresh(mutations)) {
				this.scheduleFileExplorerStatusRefresh(150);
			}
		});
		this.fileExplorerObserver.observe(target, {
			attributeFilter: ["aria-expanded", "data-path"],
			attributes: true,
			childList: true,
			subtree: true,
		});
	}

	decorateFileExplorer() {
		this.clearFileExplorerDecorations();
		for (const { vaultPath, target, isFolder } of this.getFileExplorerPathTargets()) {
			const status = this.fileStatus.get(vaultPath);
			if (!status) {
				continue;
			}

			if (isFolder) {
				if (this.settings.showFolderStatusMarkers && status === "unpushed") {
					target.addClass("easy-push-explorer-folder-status");
				}
				continue;
			}

			target.addClass("easy-push-explorer-status");
			target.addClass(status === "pushed" ? "is-pushed" : "is-unpushed");
		}
	}

	private clearFileExplorerDecorations() {
		for (const el of Array.from(document.querySelectorAll<HTMLElement>(".easy-push-explorer-status, .easy-push-explorer-folder-status"))) {
			el.removeClass("easy-push-explorer-status");
			el.removeClass("easy-push-explorer-folder-status");
			el.removeClass("is-pushed");
			el.removeClass("is-unpushed");
		}
	}

	private async getVisibleFileExplorerStatuses(): Promise<Map<string, PushState>> {
		const vaultStates = new Map<string, PushState>();
		const fileVaultPaths = new Set<string>();
		const folderVaultPaths = new Set<string>();

		for (const { vaultPath, isFolder } of this.getFileExplorerPathTargets()) {
			if (isFolder) {
				if (this.settings.showFolderStatusMarkers) {
					folderVaultPaths.add(vaultPath);
				}
			} else {
				fileVaultPaths.add(vaultPath);
			}
		}

		await this.addVisibleFileStatuses(vaultStates, Array.from(fileVaultPaths));

		if (this.settings.showFolderStatusMarkers) {
			await this.addVisibleFolderStatuses(vaultStates, Array.from(folderVaultPaths));
		}

		return vaultStates;
	}

	private async addVisibleFileStatuses(vaultStates: Map<string, PushState>, vaultPaths: string[]) {
		const repoPathByVaultPath = await this.vaultPathsToRepoPaths(vaultPaths);
		if (repoPathByVaultPath.size === 0) {
			return;
		}

		const repoStates = await this.git.getPushStatesForPaths(Array.from(repoPathByVaultPath.values()));
		for (const [vaultPath, repoPath] of repoPathByVaultPath) {
			const state = repoStates.get(repoPath);
			if (state) {
				vaultStates.set(vaultPath, state);
			}
		}
	}

	private async addVisibleFolderStatuses(vaultStates: Map<string, PushState>, vaultPaths: string[]) {
		const repoPathByVaultPath = await this.vaultPathsToRepoPaths(vaultPaths);
		if (repoPathByVaultPath.size === 0) {
			return;
		}

		const repoStates = await this.git.getUnpushedStatesForPaths(Array.from(repoPathByVaultPath.values()));
		for (const [vaultPath, repoPath] of repoPathByVaultPath) {
			if (repoStates.get(repoPath) === "unpushed") {
				vaultStates.set(vaultPath, "unpushed");
			}
		}
	}

	private getFileExplorerPathTargets(): FileExplorerPathTarget[] {
		const pathTargets = new Map<string, { target: HTMLElement; isFolder: boolean }>();
		for (const el of Array.from(document.querySelectorAll<HTMLElement>(FILE_EXPLORER_PATH_SELECTOR))) {
			const filePath = el.getAttr("data-path");
			if (!filePath) {
				continue;
			}
			const vaultPath = normalizePath(filePath);
			const target = getFileExplorerStatusTarget(el);
			const isFolder = this.isFolderPathTarget(vaultPath, target);
			if (!this.settings.showFolderStatusMarkers && isFolder) {
				continue;
			}
			const key = `${isFolder ? "folder" : "file"}:${vaultPath}`;
			const existing = pathTargets.get(key);
			if (!existing || shouldReplaceFileExplorerStatusTarget(existing.target, target)) {
				pathTargets.set(key, { target, isFolder });
			}
		}

		return Array.from(pathTargets.entries()).map(([key, { target, isFolder }]) => ({
			vaultPath: key.slice(key.indexOf(":") + 1),
			target,
			isFolder,
		}));
	}

	private isFolderPathTarget(vaultPath: string, target: HTMLElement): boolean {
		const file = this.app.vault.getAbstractFileByPath(vaultPath);
		if (file) {
			return !(file instanceof TFile);
		}

		return isFileExplorerFolderStatusTarget(target);
	}

	private async vaultPathsToRepoPaths(vaultPaths: string[]): Promise<Map<string, string>> {
		if (vaultPaths.length === 0) {
			return new Map();
		}

		const pushScope = await this.git.getPushScope();
		const vaultBasePath = getVaultBasePath(this.app);
		const repoPathByVaultPath = new Map<string, string>();

		for (const vaultPath of vaultPaths) {
			const normalizedVaultPath = normalizePath(vaultPath);
			let repoPath: string;
			if (!vaultBasePath) {
				repoPath = normalizeRepoPath(normalizedVaultPath);
			} else {
				const absoluteVaultFile = path.join(vaultBasePath, normalizedVaultPath);
				repoPath = normalizeRepoPath(path.relative(pushScope.repoPath, absoluteVaultFile));
			}

			if (repoPath.startsWith("..") || !isWithinScope(repoPath, pushScope.scope)) {
				continue;
			}

			repoPathByVaultPath.set(normalizedVaultPath, repoPath);
		}

		return repoPathByVaultPath;
	}

	previewFile(file: PushFile) {
		new ChangePreviewModal(this.app, this.git, file).open();
	}

	private getActiveFile(): TFile | null {
		return this.app.workspace.getActiveFile();
	}

	private async vaultPathToRepoPath(vaultPath: string): Promise<string | null> {
		const pushScope = await this.git.getPushScope();
		const vaultBasePath = getVaultBasePath(this.app);
		if (!vaultBasePath) {
			const normalized = normalizeRepoPath(vaultPath);
			return isWithinScope(normalized, pushScope.scope) ? normalized : null;
		}

		const absoluteVaultFile = path.join(vaultBasePath, vaultPath);
		const relative = normalizeRepoPath(path.relative(pushScope.repoPath, absoluteVaultFile));
		if (relative.startsWith("..")) {
			return null;
		}

		return isWithinScope(relative, pushScope.scope) ? relative : null;
	}
}

class EasyPushView extends ItemView {
	private files: PushFile[] = [];
	private selected = new Set<string>();
	private filter: FileFilter = "changed";
	private visibleLimit = FILE_LIST_PAGE_SIZE;
	private totalFiles = 0;
	private changedFileCount = 0;
	private syncStatus: SyncStatus = emptySyncStatus();
	private listLimited = false;
	private listEl?: HTMLElement;
	private actionButton?: HTMLButtonElement;
	private allButton?: HTMLButtonElement;
	private selectAllButton?: HTMLButtonElement;
	private clearButton?: HTMLButtonElement;
	private selectionEl?: HTMLElement;
	private lastPushEl?: HTMLElement;
	private spinnerEl?: HTMLElement;
	private statusEl?: HTMLElement;
	private filterButtons = new Map<FileFilter, HTMLButtonElement>();

	constructor(leaf: WorkspaceLeaf, private readonly plugin: EasyPushPlugin) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_EASY_PUSH;
	}

	getDisplayText(): string {
		return "Easy Push";
	}

	getIcon(): string {
		return "upload-cloud";
	}

	isMounted(): boolean {
		return Boolean(this.listEl && this.statusEl);
	}

	async onOpen() {
		const container = this.containerEl.children[1];
		container.empty();
		container.addClass("easy-push-view");

		const header = container.createDiv({ cls: "easy-push-header" });
		header.createEl("h2", { text: "Easy Push" });
		const refreshButton = header.createEl("button", {
			cls: "clickable-icon easy-push-icon-button",
			attr: { "aria-label": "Refresh" },
		});
		setIcon(refreshButton, "refresh-cw");
		this.registerDomEvent(refreshButton, "click", () => this.refresh());

		const statusLine = container.createDiv({ cls: "easy-push-status-line" });
		this.spinnerEl = statusLine.createSpan({ cls: "easy-push-spinner", attr: { "aria-hidden": "true" } });
		setIcon(this.spinnerEl, "loader-circle");
		this.statusEl = statusLine.createDiv({ cls: "easy-push-status", attr: { role: "status", "aria-live": "polite" } });
		this.lastPushEl = container.createDiv({ cls: "easy-push-last-push" });

		const filterTabs = container.createDiv({
			cls: "easy-push-filter-tabs",
			attr: { role: "tablist", "aria-label": "Push file filter" },
		});
		this.addFilterTab(filterTabs, "changed", "Changes");
		this.addFilterTab(filterTabs, "all", "All");
		this.updateFilterTabs();

		const actions = container.createDiv({ cls: "easy-push-actions" });
		this.actionButton = actions.createEl("button", {
			text: "Push selected",
			cls: "mod-cta",
		});
		this.registerDomEvent(this.actionButton, "click", () => this.plugin.pushSelectedFiles());

		this.allButton = actions.createEl("button", { text: "Push all" });
		this.registerDomEvent(this.allButton, "click", () => this.plugin.pushAllUnpushedFiles());

		const selection = container.createDiv({ cls: "easy-push-selection" });
		this.selectionEl = selection.createSpan({ attr: { "aria-live": "polite" } });
		const selectionActions = selection.createDiv({ cls: "easy-push-selection-actions" });
		this.selectAllButton = selectionActions.createEl("button", { text: "Select all" });
		this.clearButton = selectionActions.createEl("button", { text: "Clear" });
		this.registerDomEvent(this.selectAllButton, "click", () => {
			if (this.plugin.isBusy) return;
			for (const file of this.files) if (file.state === "unpushed") this.selected.add(file.repoPath);
			this.renderFiles();
		});
		this.registerDomEvent(this.clearButton, "click", () => {
			if (this.plugin.isBusy) return;
			this.selected.clear();
			this.renderFiles();
		});

		this.listEl = container.createDiv({ cls: "easy-push-list" });
		await this.refresh();
	}

	getSelectedFiles(): string[] {
		return Array.from(this.selected);
	}

	getCurrentFiles(): PushFile[] {
		return this.files;
	}

	setStatusMessage(message: string) {
		this.statusEl?.setText(this.plugin.isBusy && this.plugin.operationMessage ? this.plugin.operationMessage : message);
	}

	updateActivity() {
		this.updateActionState();
		this.spinnerEl?.toggleClass("is-active", this.plugin.isBusy);
		if (this.lastPushEl) {
			const date = new Date(this.plugin.settings.lastSuccessfulPush);
			this.lastPushEl.setText(Number.isNaN(date.getTime()) ? "No successful push recorded yet" : `Last pushed: ${date.toLocaleString()}`);
			this.lastPushEl.setAttr("title", "Last successful push from Easy Push on this vault.");
		}
	}

	async refresh() {
		if (!this.listEl || !this.statusEl) {
			return;
		}

		this.setStatusMessage("Loading file status...");
		this.updateActivity();
		this.listEl.empty();

		try {
			const setupStatus = await this.plugin.git.getRepoSetupStatus();
			if (!setupStatus.ready) {
				this.files = [];
				this.selected.clear();
				this.totalFiles = 0;
				this.changedFileCount = 0;
				this.syncStatus = emptySyncStatus();
				this.listLimited = false;
				this.renderSetupPrompt(setupStatus);
				return;
			}

			const result = await this.plugin.git.getPushFiles(
				this.filter,
				this.filter === "changed" ? NO_GIT_ENTRY_LIMIT : this.visibleLimit,
			);
			this.files = result.files;
			this.totalFiles = result.totalFiles;
			this.changedFileCount = result.changedFiles;
			this.syncStatus = await this.plugin.git.getSyncStatus();
			this.listLimited = result.limited;
			const currentPaths = new Set(this.files.filter(file => file.state === "unpushed").map((file) => file.repoPath));
			for (const selectedPath of Array.from(this.selected)) {
				if (!currentPaths.has(selectedPath)) {
					this.selected.delete(selectedPath);
				}
			}
			await this.plugin.refreshFileStatus(this.files);
			this.renderFiles();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.files = [];
			this.selected.clear();
			this.totalFiles = 0;
			this.changedFileCount = 0;
			this.syncStatus = emptySyncStatus();
			this.listLimited = false;
			if (isGitTimeoutError(message)) {
				this.renderFiles();
				return;
			}

			this.setStatusMessage(message);
			this.updateActivity();
		}
	}

	private renderSetupPrompt(status: RepositorySetupStatus) {
		const listEl = this.listEl;
		const statusEl = this.statusEl;
		if (!listEl || !statusEl) {
			return;
		}

		statusEl.setText("Push needs setup");
		listEl.empty();

		const prompt = listEl.createDiv({ cls: "easy-push-setup-prompt" });
		prompt.createDiv({
			cls: "easy-push-setup-title",
			text: setupStatusTitle(status),
		});
		prompt.createDiv({
			cls: "easy-push-setup-description",
			text: "Paste one Git remote URL and Easy Push will connect this vault.",
		});
		const button = prompt.createEl("button", {
			text: "Set up Easy Push",
			cls: "mod-cta",
		});
		this.registerDomEvent(button, "click", async () => {
			if (await this.plugin.setupPushing(status)) {
				await this.refresh();
			}
		});
		this.updateActionState();
	}

	private renderFiles() {
		const listEl = this.listEl;
		const statusEl = this.statusEl;
		if (!listEl || !statusEl) {
			return;
		}

		listEl.empty();
		const visibleFiles = this.files;
		this.setStatusMessage(this.statusText());
		this.updateActivity();

		if (visibleFiles.length === 0) {
			listEl.createDiv({
				cls: "easy-push-empty",
				text: this.filter === "changed"
					? "No changes ready to push."
					: "No files found in the configured push folder.",
			});
			this.updateActionState();
			return;
		}

		for (const file of visibleFiles) {
			const row = listEl.createDiv({
				cls: `easy-push-row is-${file.state}${this.selected.has(file.repoPath) ? " is-selected" : ""}`,
				attr: {
					role: "button",
					title: file.displayPath,
					"aria-label": `${file.displayPath}, ${file.statusText}`,
					tabindex: "0",
				},
			});
			this.registerDomEvent(row, "click", () => this.plugin.openVaultFile(file.vaultPath));
			this.registerDomEvent(row, "keydown", (event) => {
				if (event.target === row && (event.key === "Enter" || event.key === " ")) {
					event.preventDefault();
					void this.plugin.openVaultFile(file.vaultPath);
				}
			});
			const checkboxWrap = row.createDiv({ cls: "easy-push-check" });

			if (file.state === "unpushed") {
				const checkbox = checkboxWrap.createEl("input", {
					type: "checkbox",
					attr: { "aria-label": `Select ${file.displayPath}` },
				});
				checkbox.checked = this.selected.has(file.repoPath);
				this.registerDomEvent(checkbox, "click", (event) => event.stopPropagation());
				this.registerDomEvent(checkbox, "change", () => {
					if (checkbox.checked) {
						this.selected.add(file.repoPath);
					} else {
						this.selected.delete(file.repoPath);
					}
					row.toggleClass("is-selected", checkbox.checked);
					this.updateActionState();
				});
			} else {
				checkboxWrap.createSpan({ cls: "easy-push-check-placeholder" });
			}

			const info = row.createDiv({ cls: "easy-push-file-info" });
			const parentPath = path.posix.dirname(file.displayPath);
			info.createDiv({ cls: "easy-push-file-path", text: path.posix.basename(file.displayPath) });
			if (parentPath !== ".") info.createDiv({ cls: "easy-push-file-folder", text: parentPath });
			row.createSpan({ cls: "easy-push-file-status", text: file.statusText === "Untracked" ? "New" : file.statusText });
			if (file.state === "unpushed") {
				const preview = row.createEl("button", { cls: "clickable-icon easy-push-preview-button", attr: { "aria-label": `Preview changes to ${file.displayPath}`, title: "Preview changes" } });
				setIcon(preview, "file-diff");
				this.registerDomEvent(preview, "click", (event) => { event.stopPropagation(); this.plugin.previewFile(file); });
			}
		}

		if (this.listLimited) {
			const showMoreButton = listEl.createEl("button", {
				cls: "easy-push-show-more",
				text: this.filter === "changed" ? "Show more changes" : "Show more pushed files",
			});
			this.registerDomEvent(showMoreButton, "click", () => {
				this.visibleLimit += FILE_LIST_PAGE_SIZE;
				void this.refresh();
			});
		}

		this.updateActionState();
	}

	private statusText(): string {
		const syncText = syncStatusText(this.syncStatus);
		if (this.filter === "changed") {
			return joinStatusParts([`${this.changedFileCount} ${pluralize("change", this.changedFileCount)} ready to push`, syncText]);
		}

		if (this.listLimited) {
			const pushedCount = this.totalFiles - this.changedFileCount;
			const visiblePushedCount = this.files.filter((file) => file.state === "pushed").length;
			if (this.files.length === 0) {
				return joinStatusParts(["0 changes ready to push", syncText]);
			}
			return joinStatusParts([
				`${this.changedFileCount} ${pluralize("change", this.changedFileCount)} ready to push`,
				`${visiblePushedCount} of ${pushedCount} pushed`,
				syncText,
			]);
		}

		const pushedCount = this.totalFiles - this.changedFileCount;
		if (pushedCount === 0) {
			return joinStatusParts([`${this.changedFileCount} ${pluralize("change", this.changedFileCount)} ready to push`, syncText]);
		}

		return joinStatusParts([
			`${this.changedFileCount} ${pluralize("change", this.changedFileCount)} ready to push`,
			`${pushedCount} pushed`,
			syncText,
		]);
	}

	private addFilterTab(container: HTMLElement, filter: FileFilter, label: string) {
		const button = container.createEl("button", {
			cls: "easy-push-filter-tab",
			text: label,
			attr: { role: "tab", type: "button" },
		});
		this.filterButtons.set(filter, button);
		this.registerDomEvent(button, "click", () => {
			if (this.filter === filter) {
				return;
			}
			this.filter = filter;
			this.visibleLimit = FILE_LIST_PAGE_SIZE;
			this.updateFilterTabs();
			void this.refresh();
		});
	}

	private updateFilterTabs() {
		for (const [filter, button] of this.filterButtons) {
			const selected = filter === this.filter;
			button.toggleClass("is-active", selected);
			button.setAttr("aria-selected", String(selected));
			button.setAttr("tabindex", selected ? "0" : "-1");
		}
	}

	private updateActionState() {
		const busy = this.plugin.isBusy;
		const selectable = this.files.filter(file => file.state === "unpushed");
		const count = this.selected.size;
		this.selectionEl?.setText(`${count} selected`);
		if (this.actionButton) {
			this.actionButton.disabled = busy || count === 0;
			this.actionButton.setText(busy ? "Pushing…" : count ? `Push selected (${count})` : "Push selected");
		}
		if (this.allButton) this.allButton.disabled = busy || (this.changedFileCount === 0 && this.syncStatus.ahead === 0);
		if (this.selectAllButton) this.selectAllButton.disabled = busy || selectable.length === 0 || selectable.every(file => this.selected.has(file.repoPath));
		if (this.clearButton) this.clearButton.disabled = busy || count === 0;
		for (const checkbox of Array.from(this.listEl?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? [])) checkbox.disabled = busy;
	}

}

class ChangePreviewModal extends Modal {
	private closed = false;

	constructor(app: App, private readonly git: GitService, private readonly file: Pick<PushFile, "repoPath" | "displayPath">) {
		super(app);
	}

	async onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		this.modalEl.addClass("easy-push-diff-modal");
		contentEl.createEl("h2", { text: path.posix.basename(this.file.displayPath) });
		contentEl.createEl("p", { cls: "easy-push-diff-path", text: this.file.displayPath });
		const description = contentEl.createDiv({ cls: "easy-push-form-description easy-push-diff-description", text: "Read-only file preview." });
		const body = contentEl.createDiv({ cls: "easy-push-diff-body", attr: { "aria-busy": "true" } });
		body.setText("Loading changes…");
		const close = contentEl.createDiv({ cls: "easy-push-confirm-actions" }).createEl("button", { text: "Close" });
		close.onClickEvent(() => this.close());
		try {
			const preview = await this.git.getFilePreview(this.file.repoPath);
			if (this.closed) return;
			body.empty();
			description.setText(preview.truncated ? "Preview shortened for large files. Open the file to review the rest." : "Uncommitted changes compared with the latest local commit. Your files and staging are unchanged.");
			const pre = body.createEl("pre", { cls: "easy-push-diff", attr: { tabindex: "0", "aria-label": "File changes" } });
			for (const line of preview.text.split("\n")) {
				const cls = /^(diff |index |---|\+\+\+|@@)/.test(line) ? "is-header"
					: line.startsWith("+") ? "is-added" : line.startsWith("-") ? "is-removed" : "";
				pre.createSpan({ cls, text: line || " " });
			}
		} catch (error) {
			if (!this.closed) body.setText(`Could not preview this file: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (!this.closed) body.setAttr("aria-busy", "false");
		}
	}

	onClose() {
		this.closed = true;
		this.contentEl.empty();
	}
}

class RepositorySetupModal extends Modal {
	private resolved = false;
	private remoteUrl = "";
	private branch = DEFAULT_BRANCH;
	private errorEl?: HTMLElement;

	constructor(
		app: App,
		private readonly status: RepositorySetupStatus,
		defaults: RepositorySetupOptions,
		private readonly resolve: (setup: RepositorySetupOptions | null) => void,
	) {
		super(app);
		this.remoteUrl = defaults.remoteUrl;
		this.branch = normalizeBranchName(defaults.branch);
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("easy-push-setup-modal");
		contentEl.createEl("h2", { text: "Set Up Easy Push" });
		contentEl.createEl("p", {
			text: setupStatusDescription(this.status),
		});

		const details = contentEl.createDiv({ cls: "easy-push-confirm-details" });
		details.createDiv({ text: `Vault repo: ${this.status.hasRepo ? this.status.repoPath : "Will initialize this vault"}` });
		details.createDiv({ text: `Branch: ${this.status.hasRepo ? this.status.branch : this.branch}` });
		details.createDiv({ text: `Remote: ${this.status.remoteUrl ?? "Not connected yet"}` });

		const form = contentEl.createDiv({ cls: "easy-push-setup-form" });
		const remoteField = form.createDiv({ cls: "easy-push-form-field" });
		remoteField.createEl("label", { text: "Git remote URL" });
		remoteField.createDiv({
			cls: "easy-push-form-description",
			text: this.status.remoteUrl
				? "Paste a new clone URL, or leave empty to remove the current origin remote."
				: "Paste a Git clone URL, or leave empty to keep this vault local for now.",
		});
		const remoteInput = remoteField.createEl("input", {
			type: "text",
			cls: "easy-push-text-input",
			attr: { placeholder: "https://github.com/user/repository.git" },
		});
		remoteInput.value = this.remoteUrl;
		remoteInput.oninput = () => {
			this.remoteUrl = remoteInput.value.trim();
			this.errorEl?.empty();
		};

		const branchField = form.createDiv({ cls: "easy-push-form-field easy-push-form-field-compact" });
		branchField.createEl("label", { text: "Default branch" });
		branchField.createDiv({
			cls: "easy-push-form-description",
			text: "Used when Easy Push initializes a new Git repo.",
		});
		const branchInput = branchField.createEl("input", {
			type: "text",
			cls: "easy-push-text-input",
			attr: { placeholder: DEFAULT_BRANCH },
		});
		branchInput.value = this.branch;
		branchInput.oninput = () => {
			this.branch = normalizeBranchName(branchInput.value);
			this.errorEl?.empty();
		};

		this.errorEl = contentEl.createDiv({ cls: "easy-push-setup-error" });

		const actions = contentEl.createDiv({ cls: "easy-push-confirm-actions" });
		const cancelButton = actions.createEl("button", { text: "Cancel" });
		cancelButton.onClickEvent(() => this.finish(null));

		const setupButton = actions.createEl("button", {
			text: "Save setup",
			cls: "mod-cta",
		});
		setupButton.onClickEvent(() => {
			this.finish({
				remoteUrl: this.remoteUrl.trim(),
				branch: normalizeBranchName(this.branch),
			});
		});
	}

	onClose() {
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolve(null);
		}
	}

	private finish(setup: RepositorySetupOptions | null) {
		this.resolved = true;
		this.resolve(setup);
		this.close();
	}
}

class BranchChoiceModal extends Modal {
	private resolved = false;
	private newBranchName = "";
	private errorEl?: HTMLElement;

	constructor(
		app: App,
		private readonly options: BranchChoiceOptions,
		private readonly resolve: (branchName: string | null) => void,
	) {
		super(app);
		this.newBranchName = normalizeBranchName(options.suggestedBranchName);
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("easy-push-confirm-modal");
		contentEl.createEl("h2", { text: this.options.title });
		contentEl.createEl("p", { text: this.options.message });

		const details = contentEl.createDiv({ cls: "easy-push-confirm-details" });
		for (const detail of this.options.details) {
			this.renderDetail(details, detail);
		}

		const branchField = contentEl.createDiv({ cls: "easy-push-form-field easy-push-branch-choice-field" });
		branchField.createEl("label", { text: "New branch name" });
		branchField.createDiv({
			cls: "easy-push-form-description",
			text: "Edit this if you want a different branch name.",
		});
		const branchInput = branchField.createEl("input", {
			type: "text",
			cls: "easy-push-text-input",
			attr: { placeholder: this.options.suggestedBranchName },
		});
		branchInput.value = this.newBranchName;

		this.errorEl = contentEl.createDiv({ cls: "easy-push-setup-error" });

		const actions = contentEl.createDiv({ cls: "easy-push-confirm-actions" });
		const cancelButton = actions.createEl("button", { text: "Cancel" });
		cancelButton.onClickEvent(() => this.finish(null));

		if (this.options.allowContinue) {
			const continueButton = actions.createEl("button", {
				text: `Continue "${this.options.branchName}"`,
			});
			continueButton.onClickEvent(() => this.finish(this.options.branchName));
		}

		const suggestedButton = actions.createEl("button", {
			text: `Use "${this.newBranchName}"`,
			cls: "mod-cta",
		});
		branchInput.oninput = () => {
			this.newBranchName = normalizeBranchName(branchInput.value);
			suggestedButton.setText(`Use "${this.newBranchName}"`);
			this.errorEl?.empty();
		};
		suggestedButton.onClickEvent(() => {
			const branchName = normalizeBranchName(this.newBranchName);
			if (branchName === this.options.branchName) {
				this.errorEl?.setText(
					this.options.allowContinue
						? "Enter a different branch name, or continue the existing branch."
						: "Enter a different branch name.",
				);
				return;
			}

			this.finish(branchName);
		});
	}

	onClose() {
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolve(null);
		}
	}

	private finish(branchName: string | null) {
		this.resolved = true;
		this.resolve(branchName);
		this.close();
	}

	private renderDetail(container: HTMLElement, detail: BranchChoiceDetail) {
		const row = container.createDiv({ cls: "easy-push-branch-detail-row" });
		row.createSpan({ text: `${detail.label}: ` });
		if (detail.branch) {
			row.createEl("code", { cls: "easy-push-branch-token", text: detail.value });
			return;
		}

		row.createSpan({ text: detail.value });
	}
}

class PushConfirmModal extends Modal {
	private resolved = false;
	private commitMessage = DEFAULT_COMMIT_MESSAGE;
	private commitMessageEdited = false;
	private branchName = DEFAULT_BRANCH;
	private errorEl?: HTMLElement;

	constructor(
		app: App,
		private readonly options: PushConfirmationOptions,
		private readonly resolve: (result: PushConfirmationResult | null) => void,
	) {
		super(app);
		this.commitMessage = options.commitMessage || DEFAULT_COMMIT_MESSAGE;
		this.branchName = normalizeBranchName(options.branchName || DEFAULT_BRANCH);
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("easy-push-confirm-modal");
		contentEl.createEl("h2", { text: this.options.title });
		contentEl.createEl("p", {
			text: "Easy Push will stage these files, create a commit, and push to the branch below.",
		});

		const details = contentEl.createDiv({ cls: "easy-push-confirm-details" });
		details.createDiv({ text: `Files: ${this.options.files.length}${this.options.limited ? "+" : ""}` });
		if (this.options.pendingCommits && this.options.pendingCommits > 0) {
			details.createDiv({ text: `Already pending commits: ${this.options.pendingCommits}` });
		}
		details.createDiv({
			text: `Rebase before push: ${this.options.pullBeforePush ? "Yes, when an upstream branch exists" : "No"}`,
		});

		const commitField = contentEl.createDiv({ cls: "easy-push-form-field easy-push-confirm-commit" });
		commitField.createEl("label", { text: "Commit message" });
		commitField.createDiv({
			cls: "easy-push-form-description",
			text: this.options.timestampCommitMessage ? "Uses local time when you press Push. You can edit it for this push." : "Used for this push.",
		});
		const commitInput = commitField.createEl("input", {
			type: "text",
			cls: "easy-push-text-input",
			attr: { placeholder: DEFAULT_COMMIT_MESSAGE },
		});
		commitInput.value = this.commitMessage;
		commitInput.oninput = () => {
			this.commitMessage = commitInput.value;
			this.commitMessageEdited = true;
			this.errorEl?.empty();
		};

		const branchField = contentEl.createDiv({ cls: "easy-push-form-field easy-push-confirm-branch" });
		branchField.createEl("label", { text: "Branch name" });
		branchField.createDiv({
			cls: "easy-push-form-description",
			text: "Easy Push creates this branch from the current branch if it does not exist.",
		});
		const branchInput = branchField.createEl("input", {
			type: "text",
			cls: "easy-push-text-input",
			attr: { placeholder: DEFAULT_BRANCH },
		});
		branchInput.value = this.branchName;
		branchInput.oninput = () => {
			this.branchName = branchInput.value;
			this.errorEl?.empty();
		};

		this.errorEl = contentEl.createDiv({ cls: "easy-push-setup-error" });

		contentEl.createEl("h3", { text: "Files to push" });
		const fileList = contentEl.createEl("ul", { cls: "easy-push-confirm-file-list" });
		const maxVisibleFiles = 8;
		for (const filePath of this.options.files.slice(0, maxVisibleFiles)) {
			const item = fileList.createEl("li");
			if (this.options.previewFile) {
				const preview = item.createEl("button", { text: filePath, cls: "easy-push-confirm-preview", attr: { type: "button", title: "Preview changes" } });
				preview.onClickEvent(() => this.options.previewFile?.(filePath));
			} else {
				item.setText(filePath);
			}
		}

		const hiddenCount = this.options.files.length - maxVisibleFiles;
		if (hiddenCount > 0) {
			fileList.createEl("li", { text: `...and ${hiddenCount} more` });
		} else if (this.options.limited) {
			fileList.createEl("li", { text: "...and more" });
		}

		const actions = contentEl.createDiv({ cls: "easy-push-confirm-actions" });
		const cancelButton = actions.createEl("button", { text: "Cancel" });
		cancelButton.onClickEvent(() => this.finish(null));

		const pushButton = actions.createEl("button", {
			text: "Push",
			cls: "mod-warning",
		});
		pushButton.onClickEvent(() => {
			const commitMessage = this.options.timestampCommitMessage && !this.commitMessageEdited
				? formatBackupCommitMessage(new Date(), this.options.dateFormat) : this.commitMessage.trim();
			if (!commitMessage) {
				this.errorEl?.setText("Enter a commit message.");
				return;
			}
			const branchName = normalizeBranchName(this.branchName || DEFAULT_BRANCH);

			this.finish({
				commitMessage,
				branchName,
				pullBeforePush: this.options.pullBeforePush,
			});
		});
	}

	onClose() {
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolve(null);
		}
	}

	private finish(result: PushConfirmationResult | null) {
		this.resolved = true;
		this.resolve(result);
		this.close();
	}
}

class GitLockModal extends Modal {
	private resolved = false;
	private working = false;

	constructor(app: App, private inspection: LockInspection, private readonly resolve: (retry: boolean) => void) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h2", { text: "Git needs a moment" });
		contentEl.createEl("p", { text: this.inspection.message });
		contentEl.createEl("p", { text: "Your push is paused at the blocked step. Retry will continue from there." });
		const errorEl = contentEl.createDiv({ cls: "easy-push-setup-error" });
		const actions = contentEl.createDiv({ cls: "easy-push-confirm-actions" });
		const cancel = actions.createEl("button", { text: "Cancel push" });
		cancel.onClickEvent(() => this.finish(false));
		const retry = actions.createEl("button", { text: "Retry", cls: "mod-cta" });
		retry.onClickEvent(() => this.finish(true));
		if (this.inspection.canRemove) {
			contentEl.createEl("p", { text: "If you have closed Git operations on this computer and any other device syncing this vault, you can remove the leftover lock and continue. The lock is never removed automatically." });
			const remove = actions.createEl("button", { text: "Remove leftover lock and retry" });
			remove.onClickEvent(async () => {
				if (this.working) return;
				this.working = true;
				remove.disabled = retry.disabled = cancel.disabled = true;
				try {
					await removeInspectedLock(this.inspection);
					this.working = false;
					this.finish(true);
				} catch (error) {
					errorEl.setText(error instanceof Error ? error.message : "Could not remove the lock. Try again.");
					this.working = false;
					remove.disabled = retry.disabled = cancel.disabled = false;
				}
			});
		}
	}

	close() {
		if (!this.working) super.close();
	}

	onClose() {
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolved = true;
			this.resolve(false);
		}
	}

	private finish(retry: boolean) {
		if (this.resolved || this.working) return;
		this.resolved = true;
		this.resolve(retry);
		this.close();
	}
}

class PushPendingModal extends Modal {
	private resolved = false;

	constructor(
		app: App,
		private readonly syncStatus: SyncStatus,
		private readonly resolve: (confirmed: boolean) => void,
	) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("easy-push-confirm-modal");
		contentEl.createEl("h2", { text: "Push pending commits?" });
		contentEl.createEl("p", {
			text: "Easy Push found commits that are already created locally but are not on the remote yet.",
		});

		const details = contentEl.createDiv({ cls: "easy-push-confirm-details" });
		details.createDiv({ text: `Commits not pushed: ${this.syncStatus.ahead}` });
		details.createDiv({ text: `Destination: ${this.syncStatus.upstream || this.syncStatus.branch}` });
		if (this.syncStatus.behind > 0) {
			details.createDiv({ text: `Remote commits not pulled: ${this.syncStatus.behind}` });
		}

		const actions = contentEl.createDiv({ cls: "easy-push-confirm-actions" });
		const cancelButton = actions.createEl("button", { text: "Cancel" });
		cancelButton.onClickEvent(() => this.finish(false));

		const pushButton = actions.createEl("button", {
			text: "Push",
			cls: "mod-warning",
		});
		pushButton.onClickEvent(() => this.finish(true));
	}

	onClose() {
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolve(false);
		}
	}

	private finish(confirmed: boolean) {
		this.resolved = true;
		this.resolve(confirmed);
		this.close();
	}
}

class EasyPushSettingTab extends PluginSettingTab {
	constructor(app: App, private readonly plugin: EasyPushPlugin) {
		super(app, plugin);
	}

	getSettingDefinitions() {
		return [
			{
				type: "group" as const,
				heading: "Setup",
				items: [{ name: "Connection", render: (setting: Setting) => this.renderConnection(setting) }],
			},
			{
				name: "Commit message",
				desc: "Choose a fixed message or an automatic backup timestamp.",
				render: (setting: Setting) => this.renderCommitMessage(setting),
			},
			{
				name: "Folder change markers",
				desc: "Add red dots to folders that contain files ready to push. File markers stay visible.",
				render: (setting: Setting) => setting.addToggle((toggle) =>
					toggle.setValue(this.plugin.settings.showFolderStatusMarkers).onChange(async (value) => {
						this.plugin.settings.showFolderStatusMarkers = value;
						await this.plugin.saveSettings();
						this.plugin.scheduleFileExplorerStatusRefresh(0);
					}),
				),
			},
			{
				type: "group" as const,
				heading: "Advanced",
				items: [
					{
						name: "Push folder",
						desc: "Optional folder inside the vault to inspect and push. Leave empty to use the whole vault.",
						render: (setting: Setting) => setting.setClass("easy-push-wide-setting").addText((text) =>
							text.setPlaceholder("Whole vault").setValue(this.plugin.settings.pushFolderPath).onChange(async (value) => {
								this.plugin.settings.pushFolderPath = normalizeRepoPath(value.trim());
								await this.plugin.saveSettings();
							}),
						),
					},
					{
						name: "Default branch",
						desc: "Used when Easy Push initializes a new Git repo and pre-fills the push branch.",
						render: (setting: Setting) => setting.setClass("easy-push-wide-setting").addText((text) =>
							text.setPlaceholder(DEFAULT_BRANCH).setValue(this.plugin.settings.defaultBranch).onChange(async (value) => {
								this.plugin.settings.defaultBranch = normalizeBranchName(value);
								await this.plugin.saveSettings();
							}),
						),
					},
					{
						name: "Rebase before push",
						desc: "After committing, rebase onto the remote branch before pushing.",
						render: (setting: Setting) => setting.addToggle((toggle) =>
							toggle.setValue(this.plugin.settings.pullBeforePush).onChange(async (value) => {
								this.plugin.settings.pullBeforePush = value;
								await this.plugin.saveSettings();
							}),
						),
					},
					{
						name: "Repository override",
						desc: "Optional local repository path. Leave empty to auto-detect from the vault.",
						render: (setting: Setting) => setting
							.setClass("easy-push-wide-setting")
							.setDesc(createRepoPathDescription())
							.addText((text) => text.setPlaceholder("Auto-detect from vault").setValue(this.plugin.settings.repoPath)
								.onChange(async (value) => {
									this.plugin.settings.repoPath = value.trim();
									await this.plugin.saveSettings();
								})),
					},
				],
			},
		];
	}

	// Obsidian versions before 1.13 use display(). Both renderers share the same rows.
	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		new Setting(containerEl).setName("Easy Push").setHeading();

		const render = (row: { name: string; desc?: string; render: (setting: Setting) => void }, container: HTMLElement) => {
			row.render(new Setting(container).setName(row.name).setDesc(row.desc ?? ""));
		};
		for (const definition of this.getSettingDefinitions()) {
			if (definition.type !== "group") {
				render(definition, containerEl);
				continue;
			}
			let groupEl = containerEl;
			if (definition.heading === "Advanced") {
				const advanced = containerEl.createEl("details", { cls: "easy-push-advanced-settings" });
				advanced.createEl("summary", { text: definition.heading });
				groupEl = advanced.createDiv({ cls: "easy-push-advanced-content" });
			} else {
				new Setting(containerEl).setName(definition.heading).setHeading();
			}
			for (const row of definition.items) render(row, groupEl);
		}
	}

	private renderConnection(setting: Setting): void {
		setting.setClass("easy-push-setting-connection").setDesc("Checking push setup...").addButton((button) =>
			button.setButtonText("Set up").setCta().onClick(async () => {
				await this.plugin.setupPushing();
				await this.updateConnectionSetting(setting);
			}),
		);
		void this.updateConnectionSetting(setting);
	}

	private renderCommitMessage(setting: Setting): void {
		setting.setClass("easy-push-message-setting").addDropdown((dropdown) => dropdown
			.addOption("custom", "Custom message")
			.addOption("timestamp", "Backup timestamp")
			.setValue(this.plugin.settings.commitMessageMode)
			.onChange(async (value) => {
				this.plugin.settings.commitMessageMode = value === "timestamp" ? "timestamp" : "custom";
				this.renderMessageOptions(messageOptions);
				await this.plugin.saveSettings();
			}));
		const messageOptions = setting.settingEl.createDiv({ cls: "easy-push-message-options" });
		this.renderMessageOptions(messageOptions);
	}

	private renderMessageOptions(messageOptions: HTMLElement): void {
		messageOptions.empty();
		if (this.plugin.settings.commitMessageMode === "timestamp") {
			messageOptions.createEl("label", { text: "Date format", attr: { for: "easy-push-date-format" } });
			const input = messageOptions.createEl("input", { type: "text", cls: "easy-push-text-input", attr: { id: "easy-push-date-format", placeholder: DEFAULT_DATE_FORMAT, maxlength: "200", "aria-describedby": "easy-push-date-help easy-push-date-preview" } });
			input.value = this.plugin.settings.dateFormat;
			messageOptions.createDiv({ cls: "easy-push-form-description", text: "YYYY year · MM month · DD day · HH hour · mm minute · ss second. Wrap literal text in [brackets].", attr: { id: "easy-push-date-help" } });
			const preview = messageOptions.createEl("code", { cls: "easy-push-date-preview", attr: { id: "easy-push-date-preview", "aria-live": "polite" } });
			const updatePreview = () => preview.setText(formatBackupCommitMessage(new Date(), this.plugin.settings.dateFormat));
			updatePreview();
			input.oninput = () => {
				this.plugin.settings.dateFormat = input.value.trim() || DEFAULT_DATE_FORMAT;
				updatePreview();
			};
			input.onchange = () => { void this.plugin.saveData(this.plugin.settings).catch(() => new Notice("Easy Push: Could not save the date format.")); };
			messageOptions.createDiv({ cls: "easy-push-form-description", text: "Preview uses local time. The timestamp refreshes when you confirm a push." });
		} else {
			messageOptions.createEl("label", { text: "Custom message", attr: { for: "easy-push-custom-message" } });
			const input = messageOptions.createEl("input", { type: "text", cls: "easy-push-text-input", attr: { id: "easy-push-custom-message", placeholder: DEFAULT_COMMIT_MESSAGE } });
			input.value = this.plugin.settings.commitMessage;
			input.oninput = () => { this.plugin.settings.commitMessage = input.value.trim() || DEFAULT_COMMIT_MESSAGE; };
			input.onchange = () => { void this.plugin.saveData(this.plugin.settings).catch(() => new Notice("Easy Push: Could not save the custom message.")); };
		}
	}

	private async updateConnectionSetting(setting: Setting) {
		try {
			const status = await this.plugin.git.getRepoSetupStatus();
			setting.setDesc(createConnectionDescription(status));
			const button = setting.controlEl.querySelector<HTMLButtonElement>("button");
			if (button) {
				button.setText(status.ready ? "Change" : "Set up");
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			setting.setDesc(`Setup check failed: ${message}`);
		}
	}
}

function formatBackupCommitMessage(date = new Date(), format = DEFAULT_DATE_FORMAT): string {
	return `vault backup: ${moment.utc(date).local().locale("en").format(format.trim() || DEFAULT_DATE_FORMAT)}`;
}

function normalizeRepoPath(filePath: string): string {
	return normalizePath(filePath).replace(/^\/+/, "").replace(/\/+$/, "");
}

function uniqueRepoPaths(filePaths: string[]): string[] {
	const uniquePaths = new Set<string>();
	for (const filePath of filePaths) {
		if (path.isAbsolute(filePath) || filePath.includes("\0")) continue;
		const normalized = normalizeRepoPath(filePath);
		if (!normalized || normalized === "." || normalized.split("/").includes("..")) {
			continue;
		}
		uniquePaths.add(normalized);
	}

	return Array.from(uniquePaths);
}

function pathStateQueryLimit(pathCount: number): number {
	return Math.min(Math.max(pathCount * 50, FILE_LIST_PAGE_SIZE), 5000);
}

function emptySyncStatus(): SyncStatus {
	return {
		ahead: 0,
		behind: 0,
		branch: "",
		upstream: "",
		hasUpstream: false,
	};
}

function pushResultSummary(result: PushResult): string {
	const destination = result.upstream || result.branch;
	const fileLabel = result.fileCount === 1 ? "file" : "files";
	const commitLabel = result.commitCount === 1 ? "commit" : "commits";
	const commit = result.commitHash ? ` (${result.commitHash})` : "";
	if (result.fileCount === 0) {
		return destination
			? `Pushed ${result.commitCount} ${commitLabel} to ${destination}${commit}.`
			: `Pushed ${result.commitCount} ${commitLabel}${commit}.`;
	}

	return destination
		? `Pushed ${result.fileCount} ${fileLabel} in ${result.commitCount} ${commitLabel} to ${destination}${commit}.`
		: `Pushed ${result.fileCount} ${fileLabel} in ${result.commitCount} ${commitLabel}${commit}.`;
}

function syncStatusText(syncStatus: SyncStatus): string {
	const parts: string[] = [];
	if (syncStatus.ahead > 0) {
		parts.push(`${syncStatus.ahead} ${pluralize("commit", syncStatus.ahead)} not pushed`);
	}
	if (syncStatus.behind > 0) {
		parts.push(`${syncStatus.behind} remote ${pluralize("commit", syncStatus.behind)} not pulled`);
	}
	return parts.join(", ");
}

function joinStatusParts(parts: string[]): string {
	return parts.filter(Boolean).join(", ");
}

function pluralize(word: string, count: number): string {
	return count === 1 ? word : `${word}s`;
}

function isRepoPathMatch(filePath: string, requestedPath: string): boolean {
	return requestedPath === "." || filePath === requestedPath || filePath.startsWith(`${requestedPath}/`);
}

function getFileExplorerStatusTarget(el: HTMLElement): HTMLElement {
	const filePath = el.getAttr("data-path");
	const closestTarget = el.closest<HTMLElement>(".nav-file-title, .nav-folder-title, .tree-item-self");
	if (closestTarget && (!filePath || closestTarget.getAttr("data-path") === filePath)) {
		return closestTarget;
	}

	const childTarget = el.querySelector<HTMLElement>(".nav-file-title, .nav-folder-title, .tree-item-self");
	return childTarget ?? el;
}

function shouldReplaceFileExplorerStatusTarget(existingTarget: HTMLElement, candidateTarget: HTMLElement): boolean {
	if (existingTarget === candidateTarget) {
		return false;
	}
	if (candidateTarget.contains(existingTarget)) {
		return false;
	}
	if (existingTarget.contains(candidateTarget)) {
		return true;
	}

	return isPreferredFileExplorerStatusTarget(candidateTarget) && !isPreferredFileExplorerStatusTarget(existingTarget);
}

function isPreferredFileExplorerStatusTarget(el: HTMLElement): boolean {
	return el.matches(".nav-file-title, .nav-folder-title, .tree-item-self");
}

function isFileExplorerFolderStatusTarget(el: HTMLElement): boolean {
	return el.matches(".nav-folder-title") || el.hasClass("nav-folder-title");
}

function fileExplorerMutationNeedsRefresh(mutations: MutationRecord[]): boolean {
	for (const mutation of mutations) {
		if (mutation.type === "attributes") {
			return true;
		}

		if (mutation.type !== "childList") {
			continue;
		}

		for (const node of Array.from(mutation.addedNodes)) {
			if (node.instanceOf(HTMLElement) && nodeMatchesFileExplorerPath(node)) {
				return true;
			}
		}

		for (const node of Array.from(mutation.removedNodes)) {
			if (node.instanceOf(HTMLElement) && nodeMatchesFileExplorerPath(node)) {
				return true;
			}
		}
	}

	return false;
}

function nodeMatchesFileExplorerPath(node: HTMLElement): boolean {
	return Boolean(node.getAttr("data-path") || node.querySelector("[data-path]"));
}

function isDefaultExcludedPushPath(filePath: string, configDir: string): boolean {
	const normalized = normalizeRepoPath(filePath);
	const configPath = normalizeRepoPath(configDir);
	if (configPath && `/${normalized}/`.includes(`/${configPath}/`)) return true;
	const parts = normalized.split("/");
	return parts.some((part) =>
		part === ".git" ||
		part === ".smart-env" ||
		part === ".trash" ||
		part === ".vscode" ||
		part === ".idea" ||
		part === ".cursor" ||
		part === ".zed" ||
		part === ".DS_Store" ||
		part === "Thumbs.db" ||
		part === "desktop.ini",
	);
}

function normalizeBranchName(branch: string): string {
	const normalized = branch.trim().replace(/\s+/g, "-");
	return normalized || DEFAULT_BRANCH;
}

function splitBranchSuggestionBase(branch: string): { baseName: string; startNumber: number } {
	const match = branch.match(/^(.*?)-(\d+)$/);
	if (!match) {
		return { baseName: branch, startNumber: 2 };
	}

	const baseName = match[1] || branch;
	const startNumber = Number.parseInt(match[2] ?? "1", 10) + 1;
	return {
		baseName,
		startNumber: Number.isFinite(startNumber) ? startNumber : 2,
	};
}

function setupStatusTitle(status: RepositorySetupStatus): string {
	if (!status.hasRepo) {
		return "Git is not initialized yet";
	}
	if (!status.remoteUrl) {
		return "No Git remote is connected";
	}
	if (!status.hasUpstream) {
		return "First push will connect the branch";
	}
	return "Ready to push";
}

function setupStatusDescription(status: RepositorySetupStatus): string {
	if (!status.hasRepo) {
		return "Easy Push can initialize this vault as a Git repository and optionally connect it to origin.";
	}
	if (!status.remoteUrl) {
		return "Easy Push found a local Git repository. Add a remote URL when you are ready to push.";
	}
	if (!status.hasUpstream) {
		return "Easy Push will use the existing origin remote and set the upstream branch on the first push. Clear the URL to remove origin.";
	}
	return "Easy Push is already connected to a Git remote. You can update origin here, or clear the URL to remove it.";
}

function createConnectionDescription(status: RepositorySetupStatus): DocumentFragment {
	const fragment = createFragment();
	const summary = fragment.createDiv({ cls: "easy-push-connection-summary" });
	summary.createDiv({
		cls: status.ready ? "easy-push-connection-ready" : "easy-push-connection-needed",
		text: status.ready ? "Ready to push" : setupStatusTitle(status),
	});

	const details = summary.createDiv({ cls: "easy-push-connection-details" });
	details.createDiv({ text: `Repository: ${status.hasRepo ? status.repoPath : "Not initialized yet"}` });
	details.createDiv({ text: `Branch: ${status.branch}` });
	details.createDiv({ text: `Remote: ${status.remoteUrl ?? "Not connected yet"}` });
	if (!status.hasUpstream && status.remoteUrl) {
		details.createDiv({ text: "First push will connect the upstream branch." });
	}

	return fragment;
}

function unquotePorcelainPath(filePath: string): string {
	if (!filePath.startsWith("\"") || !filePath.endsWith("\"")) {
		return filePath;
	}

	try {
		return JSON.parse(filePath) as string;
	} catch {
		return filePath.slice(1, -1);
	}
}

function isWithinScope(filePath: string, scope: string): boolean {
	if (scope === ".") {
		return true;
	}

	return filePath === scope || filePath.startsWith(`${scope}/`);
}

function relativeRepoPath(repoPath: string, childPath: string): string {
	const relative = normalizeRepoPath(path.relative(repoPath, childPath));
	if (!relative || relative.startsWith("..")) {
		return "";
	}

	return relative;
}

function joinRepoPaths(...parts: string[]): string {
	return normalizeRepoPath(parts.filter(Boolean).join("/"));
}

function resolvePushBase(vaultScope: string, pushFolder: string): string {
	if (!pushFolder) {
		return vaultScope;
	}

	if (!vaultScope || pushFolder === vaultScope || pushFolder.startsWith(`${vaultScope}/`)) {
		return pushFolder;
	}

	return joinRepoPaths(vaultScope, pushFolder);
}

function toDisplayPath(filePath: string, displayBase: string): string {
	if (!displayBase) {
		return filePath;
	}

	if (filePath === displayBase) {
		return path.basename(filePath);
	}

	return filePath.startsWith(`${displayBase}/`) ? filePath.slice(displayBase.length + 1) : filePath;
}

function getVaultBasePath(app: App): string | null {
	const adapter = app.vault.adapter as { basePath?: string };
	return adapter.basePath ?? null;
}

function createRepoPathDescription(): DocumentFragment {
	const fragment = createFragment();
	fragment.appendText("Optional. Leave empty unless the Git repository is outside this vault. Use a local folder path, not a remote URL. Example: ");
	fragment.createEl("code", { text: "/Users/you/Projects/notes-repo" });
	return fragment;
}
