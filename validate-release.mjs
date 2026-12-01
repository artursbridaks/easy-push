import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { transformSync } from "esbuild";

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

function requireValid(condition, message) {
	if (!condition) throw new Error(message);
}

function readAsset(file) {
	const stat = lstatSync(file);
	requireValid(stat.isFile() && stat.size > 0, `${file} must be a non-empty regular file.`);
	const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
	requireValid(text.trim() && !text.includes("\0"), `${file} must contain UTF-8 text.`);
	return text;
}

try {
	const { values } = parseArgs({
		options: { tag: { type: "string" }, "versions-only": { type: "boolean" } },
	});
	const manifest = JSON.parse(readAsset("manifest.json"));
	const pkg = readJson("package.json");
	const lock = readJson("package-lock.json");
	const versions = readJson("versions.json");
	const { version, minAppVersion } = manifest;
	requireValid(typeof version === "string" && versionPattern.test(version), "manifest.json version must use x.y.z.");
	requireValid(typeof minAppVersion === "string" && versionPattern.test(minAppVersion), "manifest.json minAppVersion must use x.y.z.");
	requireValid(manifest.id === "easy-push" && manifest.isDesktopOnly === true, "manifest.json must describe the desktop Easy Push plugin.");
	for (const field of ["name", "description", "author"]) {
		requireValid(typeof manifest[field] === "string" && manifest[field].trim(), `manifest.json must provide a ${field}.`);
	}
	requireValid(pkg.version === version, `package.json version must match manifest.json (${version}).`);
	requireValid(lock.version === version && lock.packages?.[""]?.version === version, `Both root versions in package-lock.json must match manifest.json (${version}).`);
	requireValid(versions && typeof versions === "object" && !Array.isArray(versions), "versions.json must be an object.");
	for (const [pluginVersion, appVersion] of Object.entries(versions)) {
		requireValid(versionPattern.test(pluginVersion) && typeof appVersion === "string" && versionPattern.test(appVersion), "versions.json must map plugin versions to Obsidian versions in x.y.z format.");
	}
	requireValid(versions[version] === minAppVersion, `versions.json must map ${version} to ${minAppVersion}.`);
	requireValid(values.tag === undefined || values.tag === version, `The release tag must be exactly ${version}.`);

	if (!values["versions-only"]) {
		const bundle = readAsset("main.js");
		requireValid(/\bmodule\.exports\s*=/.test(bundle), "main.js must export the Obsidian plugin as CommonJS.");
		execFileSync(process.execPath, ["--check", "main.js"], { stdio: "inherit" });
		const css = transformSync(readAsset("styles.css"), { loader: "css", sourcefile: "styles.css", minify: true });
		requireValid(css.code.trim() && css.warnings.length === 0, `styles.css must contain valid CSS. ${css.warnings.map(({ text }) => text).join(" ")}`);
	}

	console.log(`Validated Easy Push ${version}${values["versions-only"] ? " metadata" : " metadata and all three release assets"}.`);
} catch (error) {
	console.error(`Release validation failed: ${error.message}`);
	process.exitCode = 1;
}
