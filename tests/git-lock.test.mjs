import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const exec = promisify(execFile);
const root = await fs.mkdtemp(path.join(os.tmpdir(), "easy-push-tests-"));
const source = await fs.readFile(new URL("../main.ts", import.meta.url), "utf8");
await build({
	stdin: { contents: source + "\nexport { GitService, GitLockModal, PushConfirmModal, EasyPushView, formatBackupCommitMessage };", resolveDir: process.cwd(), loader: "ts" },
	bundle: true, platform: "node", format: "esm", outfile: path.join(root, "plugin.mjs"),
	plugins: [{ name: "obsidian-test-double", setup(builder) {
		builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "test" }));
		builder.onLoad({ filter: /.*/, namespace: "test" }, () => ({ resolveDir: process.cwd(), contents: `
			import momentImpl from "moment"; export const moment = momentImpl;
			export class Plugin { constructor(app) { this.app = app; } }
			export class Notice { setMessage() {} hide() {} }
			export class Modal { constructor() { this.contentEl = globalThis.__createTestElement?.(); } close() { this.onClose?.(); } }
			export class App {} export class ItemView {}
			export class Menu {} export class PluginSettingTab {} export class Setting {}
			export class TAbstractFile {} export class TFile {} export class WorkspaceLeaf {}
			export const setIcon = () => {}; export const normalizePath = p => p.replaceAll('\\\\', '/');
		` }));
	} }],
});
await build({ entryPoints: ["git-lock.ts"], bundle: true, platform: "node", format: "esm", outfile: path.join(root, "lock.mjs") });
const { default: Plugin, GitService, PushConfirmModal, EasyPushView, formatBackupCommitMessage } = await import(pathToFileURL(path.join(root, "plugin.mjs")));
const { withIndexLockRetry, GitBusyError, isIndexLockError, gitEnvironment, inspectIndexLock, removeInspectedLock, assertNoLockUsers } = await import(pathToFileURL(path.join(root, "lock.mjs")));
test.after(() => fs.rm(root, { recursive: true, force: true }));
const locked = () => Object.assign(new Error("blocked"), { stderr: "fatal: Unable to create '/vault/.git/index.lock': File exists.\n" });
const noUsers = async () => {};
const future = () => Date.now() + 120000;
async function lockFile() {
	const dir = await fs.mkdtemp(path.join(root, "lock-"));
	const file = path.join(dir, "index.lock");
	await fs.writeFile(file, "");
	return file;
}

test("backup timestamps match the requested format using local date components", () => {
	assert.equal(formatBackupCommitMessage(new Date(2026, 0, 31, 17, 25, 29)), "vault backup: 2026-01-31 17:25:29");
	assert.equal(formatBackupCommitMessage(new Date(2027, 0, 1, 0, 2, 3)), "vault backup: 2027-01-01 00:02:03");
	assert.equal(formatBackupCommitMessage(new Date(2026, 0, 31, 17, 25, 29), "DD.MM.YYYY HH:mm"), "vault backup: 31.01.2026 17:25");
	assert.equal(formatBackupCommitMessage(new Date(2026, 0, 31, 17, 25, 29), "YYYY-MM-DD[T]HH:mm:ss"), "vault backup: 2026-01-31T17:25:29");
	assert.equal(formatBackupCommitMessage(new Date(2026, 0, 31, 17, 25, 29), "  "), "vault backup: 2026-01-31 17:25:29");
});

test("existing settings keep their custom commit message", async () => {
	const plugin = new Plugin({ vault: { adapter: { basePath: root } } });
	plugin.loadData = async () => ({ commitMessage: "my notes" });
	await plugin.loadSettings();
	assert.equal(plugin.settings.commitMessageMode, "custom");
	assert.equal(plugin.settings.commitMessage, "my notes");
	assert.equal(plugin.settings.dateFormat, "YYYY-MM-DD HH:mm:ss");
});

test("confirmation refreshes timestamps at push time and respects manual edits", t => {
	class Element {
		children = [];
		constructor(tag, options = {}) { this.tag = tag; this.text = options.text; this.options = options; }
		createEl(tag, options) { const child = new Element(tag, options); this.children.push(child); return child; }
		createDiv(options) { return this.createEl("div", options); }
		empty() { this.children = []; }
		addClass() {}
		onClickEvent(callback) { this.click = callback; }
		setText(text) { this.text = text; }
		all() { return [this, ...this.children.flatMap(child => child.all())]; }
	}
	globalThis.__createTestElement = () => new Element("root");
	t.after(() => { delete globalThis.__createTestElement; });
	const now = new Date(2026, 0, 31, 17, 25, 29).getTime();
	t.mock.timers.enable({ apis: ["Date"], now });
	for (const edit of [undefined, "hand edited backup"]) {
		let confirmed;
		const modal = new PushConfirmModal({}, {
			title: "Push", files: ["note.md"], commitMessage: "stale preview",
			timestampCommitMessage: true, branchName: "main", pullBeforePush: false,
		}, result => { confirmed = result; });
		modal.onOpen();
		if (edit) {
			const input = modal.contentEl.all().find(el => el.options.cls === "easy-push-text-input");
			input.value = edit; input.oninput();
		}
		t.mock.timers.tick(1000);
		modal.contentEl.all().find(el => el.tag === "button" && el.text === "Push").click();
		assert.equal(confirmed.commitMessage, edit ?? "vault backup: 2026-01-31 17:25:30");
	}
	let customFormatResult;
	let previewedFile;
	const customFormatModal = new PushConfirmModal({}, {
		title: "Push", files: ["note.md"], commitMessage: "preview", timestampCommitMessage: true,
		dateFormat: "DD.MM.YYYY HH:mm", branchName: "main", pullBeforePush: false,
		previewFile: file => { previewedFile = file; },
	}, result => { customFormatResult = result; });
	customFormatModal.onOpen();
	customFormatModal.contentEl.all().find(el => el.options.cls === "easy-push-confirm-preview").click();
	assert.equal(previewedFile, "note.md"); assert.equal(customFormatResult, undefined);
	customFormatModal.contentEl.all().find(el => el.tag === "button" && el.text === "Push").click();
	assert.equal(customFormatResult.commitMessage, "vault backup: 31.01.2026 17:25");
});

class ViewElement {
	children = []; classes = new Set(); listeners = {};
	constructor(tag = "div", options = {}) { this.tag = tag; this.text = options.text ?? ""; this.options = options; }
	createEl(tag, options) { const child = new ViewElement(tag, options); this.children.push(child); return child; }
	createDiv(options) { return this.createEl("div", options); }
	createSpan(options) { return this.createEl("span", options); }
	empty() { this.children = []; }
	addClass(name) { this.classes.add(name); }
	toggleClass(name, on) { if (on) this.classes.add(name); else this.classes.delete(name); }
	setText(text) { this.text = text; }
	setAttr(key, value) { (this.options.attr ??= {})[key] = value; }
	all() { return [this, ...this.children.flatMap(child => child.all())]; }
	querySelectorAll() { return this.all().filter(el => el.tag === "input" && el.options.type === "checkbox"); }
	click() { if (!this.disabled) this.listeners.click?.({ stopPropagation() {} }); }
}

test("selection controls select changed files, clear them, and stay disabled throughout a push", async () => {
	const files = [
		{ repoPath: "a.md", displayPath: "a.md", vaultPath: "a.md", state: "unpushed", statusText: "Modified" },
		{ repoPath: "b.md", displayPath: "b.md", vaultPath: "b.md", state: "unpushed", statusText: "Untracked" },
		{ repoPath: "c.md", displayPath: "c.md", vaultPath: "c.md", state: "pushed", statusText: "Pushed" },
	];
	const plugin = { isBusy: false, operationMessage: "", settings: { lastSuccessfulPush: "" },
		git: { getRepoSetupStatus: async () => ({ ready: true }), getPushFiles: async () => ({ files, totalFiles: 3, changedFiles: 2, limited: false }),
			getSyncStatus: async () => ({ ahead: 0, behind: 0 }) }, refreshFileStatus: async () => {}, previewFile: () => {} };
	const view = new EasyPushView({}, plugin);
	view.containerEl = new ViewElement();
	view.containerEl.children = [new ViewElement(), new ViewElement()];
	view.registerDomEvent = (el, event, listener) => { el.listeners[event] = listener; };
	await view.onOpen();
	view.selectAllButton.click();
	assert.deepEqual(view.getSelectedFiles(), ["a.md", "b.md"]);
	assert.equal(view.selectionEl.text, "2 selected");
	assert.equal(view.actionButton.text, "Push selected (2)");
	plugin.isBusy = true; plugin.operationMessage = "Waiting for Git to finish...";
	view.updateActivity();
	assert.equal(view.actionButton.disabled, true); assert.equal(view.allButton.disabled, true);
	assert.equal(view.clearButton.disabled, true); assert.equal(view.selectAllButton.disabled, true);
	assert.ok(view.listEl.querySelectorAll().every(el => el.disabled));
	assert.equal(view.spinnerEl.classes.has("is-active"), true);
	await view.refresh();
	assert.equal(view.statusEl.text, "Waiting for Git to finish...");
	plugin.isBusy = false; view.updateActivity();
	view.clearButton.click();
	assert.deepEqual(view.getSelectedFiles(), []);
	assert.equal(view.actionButton.disabled, true); assert.equal(view.allButton.disabled, false);
	plugin.settings.lastSuccessfulPush = "2026-01-31T17:25:29.000Z";
	view.updateActivity();
	assert.match(view.lastPushEl.text, /^Last pushed:/);
});

test("last successful push time persists only on success, including when UI refresh fails", async () => {
	const plugin = new Plugin({ vault: { adapter: { basePath: root } }, workspace: { getLeavesOfType: () => [] } });
	let saved;
	plugin.saveData = async data => { saved = structuredClone(data); };
	plugin.refreshPushState = async () => { throw new Error("view refresh unavailable"); };
	await plugin.runPush(async () => ({ commands: [], fileCount: 1, commitCount: 1, commitHash: "abc123", branch: "main", upstream: "origin/main" }));
	assert.ok(saved.lastSuccessfulPush);
	const previous = saved.lastSuccessfulPush;
	await plugin.runPush(async () => { throw new Error("network failure"); });
	assert.equal(plugin.settings.lastSuccessfulPush, previous);
	assert.equal(plugin.isBusy, false);
});

test("recognizes index contention without retrying unrelated failures", async () => {
	assert.equal(isIndexLockError(locked()), true);
	assert.equal(isIndexLockError(new Error("Unable to create 'C:\\vault\\.git\\index.lock': File exists.")), true);
	assert.equal(isIndexLockError(new Error("Unable to create '/vault/.git/index.lock': Permission denied")), false);
	assert.equal(isIndexLockError(new Error("Unable to create '/vault/.git/HEAD.lock': File exists.")), false);
	let calls = 0;
	const denied = new Error("Permission denied");
	await assert.rejects(withIndexLockRetry(async () => { calls++; throw denied; }), e => e === denied);
	assert.equal(calls, 1);
});

test("temporary contention clears automatically without a dialog", async () => {
	let calls = 0, waiting = 0, dialogs = 0;
	const result = await withIndexLockRetry(async () => { if (++calls < 3) throw locked(); return "done"; },
		async () => { dialogs++; return false; }, () => waiting++, [0, 0]);
	assert.equal(result, "done"); assert.equal(waiting, 1); assert.equal(dialogs, 0);
});

test("persistent contention stops cleanly on cancel", async () => {
	let calls = 0;
	await assert.rejects(withIndexLockRetry(async () => { calls++; throw locked(); }, async () => false, undefined, [0]), GitBusyError);
	assert.equal(calls, 2);
});

test("recovery retries the blocked step once the user clears the lock", async () => {
	let recovered = false, calls = 0;
	const result = await withIndexLockRetry(async () => { calls++; if (!recovered) throw locked(); return "continued"; },
		async () => { recovered = true; return true; }, undefined, []);
	assert.equal(result, "continued"); assert.equal(calls, 2);
});

test("Git commands preserve the normal environment and clear repository and pathspec overrides", (t) => {
	const overrides = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_GLOB_PATHSPECS"];
	for (const key of overrides) {
		const original = process.env[key];
		t.after(() => {
			if (original === undefined) delete process.env[key];
			else process.env[key] = original;
		});
		process.env[key] = "override";
	}
	const env = gitEnvironment();
	for (const key of overrides) assert.equal(env[key], undefined, key);
	assert.equal(env.GIT_LITERAL_PATHSPECS, "1");
	assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
	assert.equal(env.LC_ALL, "C");
	assert.equal(env.PATH, process.env.PATH);
});

test("recent locks cannot be removed, even when no process is running", async () => {
	const file = await lockFile();
	const inspection = await inspectIndexLock(file, noUsers);
	assert.equal(inspection.canRemove, false);
	await assert.rejects(removeInspectedLock(inspection, noUsers));
	await fs.access(file);
});

test("old locks require a successful process check and explicit removal", async () => {
	const file = await lockFile();
	const inspection = await inspectIndexLock(file, noUsers, future());
	assert.equal(inspection.canRemove, true);
	await fs.access(file);
	await removeInspectedLock(inspection, noUsers);
	await assert.rejects(fs.access(file), { code: "ENOENT" });
});

test("active operations and failed checks never enable removal", async () => {
	for (const message of ["A Git operation is running", "Could not verify lock ownership"]) {
		const file = await lockFile();
		const inspection = await inspectIndexLock(file, async () => { throw new Error(message); }, future());
		assert.equal(inspection.canRemove, false); assert.equal(inspection.message, message);
		await fs.access(file);
	}
});

test("process and handle probes fail closed", { skip: process.platform === "win32" }, async () => {
	await assert.rejects(assertNoLockUsers("/lock", async () => { throw new Error("ps denied"); }), /Could not check/);
	await assert.rejects(assertNoLockUsers("/lock", async () => ({ stdout: "/usr/bin/git\n", stderr: "" })), /Git operation is running/);
	await assert.rejects(assertNoLockUsers("/lock", async () => ({ stdout: "/usr/bin/git-remote-https\n", stderr: "" })), /Git operation is running/);
	await assert.rejects(assertNoLockUsers("/lock", async binary => {
		if (binary.endsWith("ps")) return { stdout: "/usr/bin/node\n", stderr: "" };
		return { stdout: "1234\n", stderr: "" };
	}), /lock open/);
	await assert.rejects(assertNoLockUsers("/lock", async binary => {
		if (binary.endsWith("ps")) return { stdout: "/usr/bin/node\n", stderr: "" };
		throw Object.assign(new Error("missing lsof"), { code: "ENOENT" });
	}), /Could not verify/);
	await assert.rejects(assertNoLockUsers("/lock", async binary => {
		if (binary.endsWith("ps")) return { stdout: "/usr/bin/node\n", stderr: "" };
		throw Object.assign(new Error("permission warning"), { code: 1, stdout: "", stderr: "permission denied" });
	}), /Could not verify/);
	await assertNoLockUsers("/lock", async binary => {
		if (binary.endsWith("ps")) return { stdout: "/usr/bin/node\n", stderr: "" };
		throw Object.assign(new Error("no holders"), { code: 1, stdout: "", stderr: "" });
	});
});

test("removal checks for newly started operations again", async () => {
	const file = await lockFile();
	const inspection = await inspectIndexLock(file, noUsers, future());
	await assert.rejects(removeInspectedLock(inspection, async () => { throw new Error("Git started"); }), /Git started/);
	await fs.access(file);
});

test("changed and replaced locks are preserved", async () => {
	const file = await lockFile();
	const inspection = await inspectIndexLock(file, noUsers, future());
	await fs.writeFile(file, "another operation");
	await assert.rejects(removeInspectedLock(inspection, noUsers), /lock changed/);
	assert.equal(await fs.readFile(file, "utf8"), "another operation");
	await fs.unlink(file);
	await fs.symlink(path.join(root, "plugin.mjs"), file);
	await assert.rejects(removeInspectedLock(inspection, noUsers), /lock changed/);
	assert.equal((await inspectIndexLock(file, noUsers, future())).canRemove, false);
});

test("a lock cleared elsewhere is harmless", async () => {
	const file = await lockFile();
	const inspection = await inspectIndexLock(file, noUsers, future());
	await fs.unlink(file);
	await removeInspectedLock(inspection, noUsers);
	assert.match((await inspectIndexLock(file, noUsers)).message, /cleared/);
});

test("overlapping pushes are ignored and the guard releases after failure", async () => {
	const plugin = new Plugin({ vault: { adapter: { basePath: root } }, workspace: { getLeavesOfType: () => [] } });
	plugin.refreshPushState = async () => {};
	let unblock;
	let calls = 0;
	const first = plugin.runPush(async () => { calls++; await new Promise(resolve => { unblock = resolve; }); throw new Error("test failure"); });
	await plugin.runPush(async () => { calls++; });
	assert.equal(calls, 1);
	unblock(); await first;
	await plugin.runPush(async () => { calls++; throw new Error("test failure"); });
	assert.equal(calls, 2);
});

const git = (cwd, ...args) => exec("git", args, { cwd, env: gitEnvironment() });
async function repository() {
	const repo = await fs.mkdtemp(path.join(root, "repo-"));
	await git(repo, "init", "-b", "main");
	await git(repo, "config", "user.name", "Easy Push Test");
	await git(repo, "config", "user.email", "test@example.invalid");
	const remote = await fs.mkdtemp(path.join(root, "remote-"));
	await git(remote, "init", "--bare");
	await git(repo, "remote", "add", "origin", remote);
	const settings = { repoPath: repo, pushFolderPath: "", defaultBranch: "main", gitBinaryPath: "git", pullBeforePush: true };
	return { repo, remote, service: new GitService(() => settings, () => repo, async () => { throw new Error("Unexpected recovery dialog"); }, () => {}) };
}

test("real Git: pushing a filename with a wildcard only includes that file", async () => {
	const { repo, remote, service } = await repository();
	await fs.writeFile(path.join(repo, "note*.md"), "selected\n");
	await fs.writeFile(path.join(repo, "note-private.md"), "unselected\n");
	await service.pushFiles(["note*.md"], "Publish one note", "main", false);
	assert.equal((await git(remote, "ls-tree", "--name-only", "refs/heads/main")).stdout, "note*.md\n");
	assert.match((await git(repo, "status", "--porcelain")).stdout, /\?\? note-private\.md/);
});

test("real Git: a push outside the configured folder is rejected before switching branches", async () => {
	const { repo, service } = await repository();
	await fs.mkdir(path.join(repo, "publish"));
	await fs.writeFile(path.join(repo, "private.md"), "private\n");
	const scopedService = new GitService(() => ({
		repoPath: repo, pushFolderPath: "publish", defaultBranch: "main", gitBinaryPath: "git",
	}), () => repo, async () => false, () => {});
	await assert.rejects(scopedService.pushFiles(["private.md"], "Backup", "new-branch", false), /inside your push folder/);
	await assert.rejects(service.pushFiles(["publish/../private.md"], "Backup", "new-branch", false), /No files selected/);
	assert.equal((await git(repo, "branch", "--show-current")).stdout, "main\n");
	assert.equal((await git(repo, "ls-files")).stdout, "");
});

test("real Git: a custom Obsidian configuration folder is excluded from listing, preview and push", async () => {
	const { repo } = await repository();
	await fs.mkdir(path.join(repo, ".vault-config"));
	await fs.writeFile(path.join(repo, ".vault-config", "settings.json"), "{}\n");
	await fs.writeFile(path.join(repo, "note.md"), "visible\n");
	const service = new GitService(() => ({
		repoPath: repo, pushFolderPath: "", defaultBranch: "main", gitBinaryPath: "git",
	}), () => repo, async () => false, () => {}, () => ".vault-config");
	assert.deepEqual((await service.getPushFiles("all")).files.map(file => file.repoPath), ["note.md"]);
	await assert.rejects(service.getFilePreview(".vault-config/settings.json"), /inside your push folder/);
	await assert.rejects(service.pushFiles([".vault-config/settings.json"], "Backup", "main", false), /inside your push folder/);
	assert.equal((await git(repo, "ls-files")).stdout, "");
});

test("real Git: previews staged and unstaged changes together without changing the index", async () => {
	const { repo, service } = await repository();
	const file = path.join(repo, "note.md");
	await fs.writeFile(file, "original\n");
	await git(repo, "add", "note.md"); await git(repo, "commit", "-m", "base");
	await fs.writeFile(file, "staged\n"); await git(repo, "add", "note.md");
	await fs.writeFile(file, "working version\n");
	const indexBefore = await fs.readFile(path.join(repo, ".git/index"));
	const preview = await service.getFilePreview("note.md");
	assert.match(preview.text, /-original/); assert.match(preview.text, /\+working version/);
	assert.doesNotMatch(preview.text, /\+staged/);
	assert.deepEqual(await fs.readFile(path.join(repo, ".git/index")), indexBefore);
	await fs.unlink(file);
	assert.match((await service.getFilePreview("note.md")).text, /-original/);
});

test("real Git: previews new files before the first commit and bounds huge or binary files", async () => {
	const { repo, service } = await repository();
	await fs.writeFile(path.join(repo, "new.md"), "hello\nworld\n");
	assert.match((await service.getFilePreview("new.md")).text, /\+hello\n\+world/);
	await fs.writeFile(path.join(repo, "huge.md"), "line\n".repeat(100000));
	const large = await service.getFilePreview("huge.md");
	assert.equal(large.truncated, true); assert.ok(large.text.split("\n").length <= 1500);
	await fs.writeFile(path.join(repo, "image.bin"), Buffer.from([1, 0, 2, 3]));
	assert.match((await service.getFilePreview("image.bin")).text, /binary file/);
	await fs.writeFile(path.join(repo, "empty.md"), "");
	assert.equal((await service.getFilePreview("empty.md")).text, "New empty file.");
	await fs.writeFile(path.join(repo, "no-newline.md"), "one line");
	assert.match((await service.getFilePreview("no-newline.md")).text, /No newline at end of file/);
	assert.equal((await git(repo, "ls-files")).stdout, "");
});

test("real Git: preview pathspecs are literal and large tracked diffs are truncated", async () => {
	const { repo, service } = await repository();
	const name = "[note]*.md";
	await fs.writeFile(path.join(repo, name), "base\n");
	await git(repo, "--literal-pathspecs", "add", "--", name); await git(repo, "commit", "-m", "base");
	await fs.writeFile(path.join(repo, name), "latest\n");
	assert.match((await service.getFilePreview(name)).text, /\+latest/);
	await fs.writeFile(path.join(repo, name), "big line\n".repeat(100000));
	const large = await service.getFilePreview(name);
	assert.equal(large.truncated, true); assert.ok(large.text.length < 150000);
});

test("real Git: preview rejects traversal and never follows untracked links outside the repository", async () => {
	const { repo, service } = await repository();
	await assert.rejects(service.getFilePreview("../secret.md"), /inside the repository/);
	await fs.symlink(root, path.join(repo, "external"));
	await assert.rejects(service.getFilePreview("external/plugin.mjs"), /outside the repository/);
	await fs.symlink(path.join(root, "plugin.mjs"), path.join(repo, "link.md"));
	const preview = await service.getFilePreview("link.md");
	assert.match(preview.text, /^New symbolic link/);
	assert.doesNotMatch(preview.text, /class GitService/);
});

test("real Git: temporary add lock recovers and pushes exactly one commit", async () => {
	const { repo, remote, service } = await repository();
	await fs.writeFile(path.join(repo, "note.md"), "selected");
	await fs.writeFile(path.join(repo, "private.md"), "unselected");
	const file = path.join(repo, ".git/index.lock");
	await fs.writeFile(file, "");
	const release = setTimeout(() => fs.unlink(file), 100);
	try { await service.pushFiles(["note.md"], "notes", "main", false); } finally { clearTimeout(release); }
	assert.equal((await git(repo, "rev-list", "--count", "HEAD")).stdout.trim(), "1");
	assert.equal((await git(remote, "rev-parse", "refs/heads/main")).stdout, (await git(repo, "rev-parse", "HEAD")).stdout);
	assert.match((await git(repo, "status", "--porcelain")).stdout, /\?\? private.md/);
});

test("real Git: large stdin pathspec commit retries without duplicate commits", async () => {
	const { repo, service } = await repository();
	const files = Array.from({ length: 105 }, (_, i) => `note ${i}.md`);
	await Promise.all(files.map(file => fs.writeFile(path.join(repo, file), "content")));
	const original = service.gitWithPathspec.bind(service);
	service.gitWithPathspec = async (args, paths, cwd) => {
		if (args[0] === "commit") {
			const lock = path.join(repo, ".git/index.lock");
			await fs.writeFile(lock, "");
			setTimeout(() => fs.unlink(lock), 100);
		}
		return original(args, paths, cwd);
	};
	await service.pushFiles(files, "many notes", "main", false);
	assert.equal((await git(repo, "rev-list", "--count", "HEAD")).stdout.trim(), "1");
	assert.equal((await git(repo, "ls-files")).stdout.trim().split("\n").length, 105);
	assert.equal((await git(repo, "status", "--porcelain")).stdout, "");
});

test("real Git: cancelling a blocked commit preserves files and staging without a second dialog", async () => {
	const { repo, service } = await repository();
	await fs.writeFile(path.join(repo, "note.md"), "keep this");
	let dialogs = 0;
	service.recoverLock = async () => { dialogs++; return false; };
	const original = service.gitWithPathspec.bind(service);
	service.gitWithPathspec = async (args, files, cwd) => {
		if (args[0] === "commit") await fs.writeFile(path.join(repo, ".git/index.lock"), "");
		return original(args, files, cwd);
	};
	await assert.rejects(service.pushFiles(["note.md"], "cancel", "main", false), error => error.name === "GitBusyError");
	assert.equal(dialogs, 1);
	assert.equal(await fs.readFile(path.join(repo, "note.md"), "utf8"), "keep this");
	await fs.access(path.join(repo, ".git/index.lock"));
	assert.match((await git(repo, "status", "--porcelain")).stdout, /A  note.md/);
	await assert.rejects(git(repo, "rev-parse", "--verify", "HEAD"));
});

test("worktree recovery resolves its own index, not the main repository index", async () => {
	const { repo, service } = await repository();
	await fs.writeFile(path.join(repo, "note.md"), "base");
	await service.pushFiles(["note.md"], "base", "main", false);
	const worktree = path.join(root, "linked-worktree");
	await git(repo, "worktree", "add", "-b", "linked", worktree);
	const lock = (await git(worktree, "rev-parse", "--git-path", "index.lock")).stdout.trim();
	assert.match(lock, /worktrees/);
	assert.notEqual(path.resolve(worktree, lock), path.join(repo, ".git/index.lock"));
	let recoveredPath;
	service.recoverLock = async p => { recoveredPath = p; return true; };
	let attempts = 0;
	await service.executeWithLockRecovery("git", worktree, async () => { if (++attempts <= 6) throw locked(); return "ok"; });
	assert.equal(recoveredPath, path.resolve(worktree, lock));
});
