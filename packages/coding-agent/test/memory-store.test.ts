import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// oxlint-disable-next-line vite-plus/prefer-vite-plus-imports -- vite-plus/test resolves outside Vitest's active runner under pnpm.
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryResources, type MemoryEntry } from "../src/core/memory-store.ts";
import { type ReflectCallContext, ResourceRegistry } from "../src/core/resource-registry.ts";

const directories: string[] = [];
const context: ReflectCallContext = {
	actor: "model",
	interface: "bash",
	realm: "isolated",
	capabilities: new Set(["read", "write", "invoke"]),
};

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function setup(trusted = true) {
	const root = mkdtempSync(join(tmpdir(), "pi-memory-"));
	directories.push(root);
	const cwd = join(root, "workspace");
	const agentDir = join(root, "agent");
	const registry = new ResourceRegistry();
	for (const resource of createMemoryResources(cwd, agentDir, () => trusted)) registry.register(resource);
	return { agentDir, cwd, registry };
}

function okf(body: string, metadata = "type: Memory"): string {
	return `---\n${metadata}\n---\n\n${body}\n`;
}

describe("memory resources", () => {
	it("requires callback comments and atomically updates usage counts", async () => {
		const { cwd, registry } = setup();
		await expect(
			registry.invoke("pi://memory/project/invalid", "write", { content: "plain text" }, context),
		).rejects.toThrow("requires OKF YAML frontmatter");
		await registry.invoke(
			"pi://memory/project/prefer-rg",
			"write",
			{ content: okf("Use rg for repository text search.", "type: Memory\ntags: [tools, search]") },
			context,
		);

		const recalled = (await registry.invoke("pi://memory/project/prefer-rg", "read", {}, context)) as {
			entries: MemoryEntry[];
			callback: { token: string };
		};
		expect(recalled.entries).toMatchObject([{ id: "prefer-rg", recallCount: 0, useCount: 0 }]);
		await expect(registry.invoke("pi://memory/project/prefer-rg", "read", {}, context)).rejects.toThrow(
			"Memory callback required",
		);
		await expect(
			registry.invoke("pi://memory/project", "callback", { token: recalled.callback.token, results: [] }, context),
		).rejects.toThrow("callback must cover exactly: prefer-rg");

		await registry.invoke(
			"pi://memory/project",
			"callback",
			{
				token: recalled.callback.token,
				results: [{ id: "prefer-rg", outcome: "used", comment: "Changed the search command to rg." }],
			},
			context,
		);
		const entries = (await registry.invoke("pi://memory/project", "list", {}, context)) as MemoryEntry[];
		expect(entries).toMatchObject([
			{
				id: "prefer-rg",
				recallCount: 1,
				useCount: 1,
				lastComment: "Changed the search command to rg.",
			},
		]);
		expect(entries[0]).not.toHaveProperty("content");
		expect(await registry.invoke("pi://memory/project", "history", { id: "prefer-rg" }, context)).toMatchObject([
			{ id: "prefer-rg", outcome: "used", comment: "Changed the search command to rg." },
		]);

		expect(readFileSync(join(cwd, ".pi", "memory", "prefer-rg.md"), "utf8")).toContain("type: Memory");
		const persisted = JSON.parse(readFileSync(join(cwd, ".pi", "memory", ".metadata.json"), "utf8"));
		expect(persisted.entries["prefer-rg"]).not.toHaveProperty("content");
		expect(persisted.pending).toEqual({});
		expect(persisted.callbacks).toHaveLength(1);
	});

	it("makes grep feedback cover every exposed memory", async () => {
		const { registry } = setup();
		await registry.invoke(
			"pi://memory/global/one",
			"write",
			{ content: okf("Prefer atomic file replacement.") },
			context,
		);
		await registry.invoke(
			"pi://memory/global/two",
			"write",
			{ content: okf("Atomic reload keeps old state.") },
			context,
		);
		const result = (await registry.invoke("pi://memory/global", "grep", { pattern: "atomic" }, context)) as {
			entries: MemoryEntry[];
			callback: { token: string; ids: string[] };
		};
		expect(result.callback.ids).toEqual(["one", "two"]);
		await registry.invoke(
			"pi://memory/global",
			"callback",
			{
				token: result.callback.token,
				results: [
					{ id: "one", outcome: "ignored", comment: "Not relevant to this change." },
					{ id: "two", outcome: "used", comment: "Applied rollback semantics." },
				],
			},
			context,
		);
		const entries = (await registry.invoke("pi://memory/global", "list", {}, context)) as MemoryEntry[];
		expect(entries.map(({ id, recallCount, useCount }) => ({ id, recallCount, useCount }))).toEqual([
			{ id: "one", recallCount: 1, useCount: 0 },
			{ id: "two", recallCount: 1, useCount: 1 },
		]);
		expect(await registry.invoke("pi://memory/global", "glob", { pattern: "t*" }, context)).toMatchObject([
			{ id: "two" },
		]);
	});

	it("indexes OKF keywords and computes Wikipedia-style backlinks after external edits", async () => {
		const { agentDir, registry } = setup();
		await registry.invoke(
			"pi://memory/global/one",
			"write",
			{ content: okf("See [[two|the second memory]].", "type: Decision\nkeywords: [atomic, reload]") },
			context,
		);
		await registry.invoke("pi://memory/global/two", "write", { content: okf("Initial body.") }, context);

		let entries = (await registry.invoke("pi://memory/global", "list", {}, context)) as MemoryEntry[];
		expect(entries).toMatchObject([
			{ id: "one", type: "Decision", keywords: ["atomic", "reload"], links: ["two"], backlinks: [] },
			{ id: "two", links: [], backlinks: ["one"] },
		]);

		writeFileSync(
			join(agentDir, "memory", "one.md"),
			okf("The link was removed.", "type: Decision\nkeywords: [changed]"),
		);
		entries = (await registry.invoke("pi://memory/global", "list", {}, context)) as MemoryEntry[];
		expect(entries).toMatchObject([
			{ id: "one", keywords: ["changed"], links: [] },
			{ id: "two", backlinks: [] },
		]);
	});

	it("gates project memory on project trust", async () => {
		const { registry } = setup(false);
		await expect(registry.invoke("pi://memory/project", "list", {}, context)).rejects.toThrow(
			"Project memory requires a trusted project",
		);
		await expect(
			registry.invoke(
				"pi://memory/global/shared",
				"write",
				{ content: okf("Global memory remains available.") },
				context,
			),
		).resolves.toMatchObject({ id: "shared" });
	});
});
