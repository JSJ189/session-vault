#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => JSON.parse(readFileSync(resolve(root, rel), "utf8"));

const manifest = read("manifest.json");
const pkg = read("package.json");
const registry = read("registry/plugin.json");

const problems = [];
const expect = (ok, message) => {
	if (!ok) problems.push(message);
};

expect(manifest.id === registry.id, `manifest.id (${manifest.id}) !== registry.id (${registry.id})`);
expect(manifest.id === pkg.name.replace(/^pi-web-ui-plugin-/, ""), "package.json name 与 manifest.id 不一致");
expect(manifest.version === pkg.version, `manifest.version (${manifest.version}) !== package.version (${pkg.version})`);
expect(manifest.author === registry.author, "manifest.author 与 registry.author 不一致");
expect(manifest.homepage === registry.homepage, "manifest.homepage 与 registry.homepage 不一致");
expect(registry.source === `${manifest.author}/${manifest.id}`, "registry.source 必须等于 <author>/<id>");
expect(/^\d+\.\d+\.\d+/.test(manifest.version), "manifest.version 需为语义化版本");
expect(Boolean(manifest.license), "manifest.license 缺失");
expect(String(registry.description).length <= 300, "registry.description 超过 300 字符");
expect(String(registry.descriptionEn ?? "").length <= 300, "registry.descriptionEn 超过 300 字符");
expect(String(registry.name).length <= 50 && String(registry.nameEn ?? "").length <= 50, "registry 名称超过 50 字符");
expect((registry.tags ?? []).length <= 10, "registry.tags 超过 10 项");

if (problems.length > 0) {
	for (const problem of problems) console.error(`✗ ${problem}`);
	process.exit(1);
}
console.log(`✓ manifest / package / registry 对齐：${manifest.id}@${manifest.version}`);
