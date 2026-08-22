import { readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import ts from "typescript";

const ignoredDirectories = new Set([".git", "coverage", "dist", "node_modules"]);
const codingAgentCore = resolve("packages/coding-agent/src/core");
const forbiddenCoreDependencies = [
	resolve("packages/coding-agent/src/cli"),
	resolve("packages/coding-agent/src/modes"),
];
const runtimePrintMode = resolve("packages/coding-agent/src/modes/print-mode.ts");
const runtimeRpcMode = resolve("packages/coding-agent/src/modes/rpc");
const forbiddenRuntimeInternals = new Set([
	resolve("packages/coding-agent/src/core/coding-agent-host.ts"),
	resolve("packages/coding-agent/src/core/model-runtime.ts"),
	resolve("packages/coding-agent/src/core/session-target.ts"),
	resolve("packages/coding-agent/src/core/settings-manager.ts"),
]);
const files = [];

function collectTypescriptFiles(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (!ignoredDirectories.has(entry.name)) {
				collectTypescriptFiles(join(directory, entry.name));
			}
			continue;
		}

		if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
			files.push(join(directory, entry.name));
		}
	}
}

function isRelativeJavaScriptSpecifier(specifier) {
	return /^\.\.?\//.test(specifier) && /\.js(?:[?#].*)?$/.test(specifier);
}

function getImportTypeSpecifier(node) {
	if (!ts.isLiteralTypeNode(node.argument)) return undefined;
	if (!ts.isStringLiteralLike(node.argument.literal)) return undefined;
	return node.argument.literal;
}

function isWithin(path, directory) {
	const pathFromDirectory = relative(directory, path);
	return pathFromDirectory === "" || (!pathFromDirectory.startsWith("..") && !isAbsolute(pathFromDirectory));
}

function isForbiddenCoreImport(file, specifier) {
	if (!specifier.startsWith(".") || !isWithin(resolve(file), codingAgentCore)) return false;
	const target = resolve(dirname(file), specifier);
	return forbiddenCoreDependencies.some((directory) => isWithin(target, directory));
}

function isForbiddenRuntimeInternalImport(file, specifier) {
	if (!specifier.startsWith(".")) return false;
	const source = resolve(file);
	if (source !== runtimePrintMode && !isWithin(source, runtimeRpcMode)) return false;
	return forbiddenRuntimeInternals.has(resolve(dirname(file), specifier));
}

if (!isForbiddenCoreImport(join(codingAgentCore, "example.ts"), "../modes/index.ts")) {
	throw new Error("Core import boundary check is not active");
}
if (!isForbiddenRuntimeInternalImport(join(runtimeRpcMode, "example.ts"), "../../core/coding-agent-host.ts")) {
	throw new Error("Runtime mode import boundary check is not active");
}

const failures = [];

collectTypescriptFiles(".");

for (const file of files.sort()) {
	const sourceText = readFileSync(file, "utf8");
	const sourceFile = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);

	function checkSpecifier(node) {
		const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
		if (isRelativeJavaScriptSpecifier(node.text)) {
			failures.push(`${file}:${line + 1}:${character + 1}: relative .js import: ${node.text}`);
		}
		if (isForbiddenCoreImport(file, node.text)) {
			failures.push(`${file}:${line + 1}:${character + 1}: core must not import ${node.text}`);
		}
		if (isForbiddenRuntimeInternalImport(file, node.text)) {
			failures.push(`${file}:${line + 1}:${character + 1}: runtime mode must not import ${node.text}`);
		}
	}

	function visit(node) {
		if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
			checkSpecifier(node.moduleSpecifier);
		} else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
			checkSpecifier(node.moduleSpecifier);
		} else if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] &&
			ts.isStringLiteralLike(node.arguments[0])
		) {
			checkSpecifier(node.arguments[0]);
		} else if (ts.isImportTypeNode(node)) {
			const specifier = getImportTypeSpecifier(node);
			if (specifier) checkSpecifier(specifier);
		}

		ts.forEachChild(node, visit);
	}

	visit(sourceFile);
}

if (failures.length > 0) {
	console.error("TypeScript import constraints failed:");
	for (const failure of failures) console.error(`  ${failure}`);
	process.exit(1);
}
