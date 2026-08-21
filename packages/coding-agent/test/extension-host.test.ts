import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionHost, ExtensionHost } from "../src/core/extensions/extension-host.ts";
import { createExtensionRuntime, loadExtensionFromFactory, loadExtensions } from "../src/core/extensions/loader.ts";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";

describe("ExtensionHost", () => {
	const tempFiles: string[] = [];
	afterEach(() => {
		for (const file of tempFiles.splice(0)) fs.rmSync(file, { force: true });
	});

	it("loads and executes an extension module in the child process", async () => {
		const file = path.join(os.tmpdir(), `pi-extension-host-${Date.now()}.mjs`);
		fs.writeFileSync(file, "export default (pi) => pi.registerFlag('loaded', { type: 'boolean', default: true })");
		tempFiles.push(file);
		const host = createExtensionHost(file);
		await expect(host.request("load", undefined, 1_000)).resolves.toBeUndefined();
		await host.unload();
		await expect(host.request("ping", "after-unload", 1_000)).rejects.toThrow("unloaded");
	});

	it("preserves read-only session methods and non-interactive UI across the process boundary", async () => {
		const file = path.join(os.tmpdir(), `pi-extension-host-context-${Date.now()}.mjs`);
		fs.writeFileSync(
			file,
			`export default (pi) => pi.registerCommand("inspect", { handler: async (_args, ctx) => {
	if (ctx.hasUI) return { selected: await ctx.ui.select("pick", ["one"]) };
	ctx.ui.setWidget("test", () => ({ render: () => [] }));
	const aborted = await ctx.abort();
	return {
		cwd: ctx.sessionManager.getCwd(),
		branch: ctx.sessionManager.getBranch().map(({ id }) => id),
		entry: ctx.sessionManager.getEntry("two").id,
		roots: ctx.sessionManager.getTree().map(({ entry }) => entry.id),
		aborted,
		tokens: ctx.getContextUsage().tokens,
	};
} });`,
		);
		tempFiles.push(file);
		const host = createExtensionHost(file);
		let callbackId = "";
		host.onNotification((notification) => {
			if (notification.method === "register_command") {
				callbackId = String((notification.params as Record<string, unknown>).id);
			}
		});
		await host.request("load", undefined, 1_000);
		const entries = [
			{ id: "one", parentId: null, type: "custom", timestamp: "1" },
			{ id: "two", parentId: "one", type: "custom", timestamp: "2" },
		];
		const sessionManager = {
			getCwd: () => "/repo",
			getSessionDir: () => "/sessions",
			getSessionId: () => "session",
			getSessionFile: () => undefined,
			getLeafId: () => "two",
			getHeader: () => null,
			getSessionName: () => undefined,
			getEntries: () => entries,
			getLabel: () => undefined,
			buildContextEntries: () => entries,
		};
		await expect(
			host.request(
				"invoke",
				{
					id: callbackId,
					args: [
						"",
						{
							hasUI: false,
							ui: { setWidget: () => undefined },
							sessionManager,
							abort: () => "yes",
							getContextUsage: () => ({ tokens: 12 }),
						},
					],
				},
				1_000,
			),
		).resolves.toEqual({
			cwd: "/repo",
			branch: ["one", "two"],
			entry: "two",
			roots: ["one"],
			aborted: "yes",
			tokens: 12,
		});
		await expect(
			host.request(
				"invoke",
				{
					id: callbackId,
					args: ["", { hasUI: true, ui: { select: async () => "one" }, sessionManager }],
				},
				1_000,
			),
		).resolves.toEqual({ selected: "one" });
		await host.unload();
	});

	it("terminates a blocked child without blocking the caller", async () => {
		const processUrl = new URL("../src/core/extensions/extension-host-worker.ts", import.meta.url);
		const host = new ExtensionHost(processUrl);
		await expect(host.request("ping", "ok", 1_000)).resolves.toBe("ok");
		await expect(host.request("block", undefined, 10)).rejects.toThrow("timed out");
		await host.terminate();
	});

	it("reports a child-process crash and leaves the parent alive", async () => {
		const file = path.join(os.tmpdir(), `pi-extension-host-crash-${Date.now()}.mjs`);
		fs.writeFileSync(file, "process.exit(23)");
		tempFiles.push(file);
		const host = createExtensionHost(file);

		await expect(host.request("load", undefined, 10_000)).rejects.toThrow("code 23");
		await host.terminate();
		await expect(host.request("ping", "still here", 1_000)).rejects.toThrow("unloaded");
	});

	it("terminates a failed extension load without stopping later extensions", async () => {
		const badFile = path.join(os.tmpdir(), `pi-extension-host-load-fail-${Date.now()}.mjs`);
		const goodFile = path.join(os.tmpdir(), `pi-extension-host-load-good-${Date.now()}.mjs`);
		fs.writeFileSync(badFile, "process.exit(29)");
		fs.writeFileSync(goodFile, "export default (pi) => pi.registerFlag('survived', { type: 'boolean' })");
		tempFiles.push(badFile, goodFile);

		const result = await loadExtensions([badFile, goodFile], os.tmpdir());
		try {
			expect(result.extensions).toHaveLength(1);
			expect(result.extensions[0]?.flags.has("survived")).toBe(true);
			expect(result.errors[0]?.path).toBe(badFile);
		} finally {
			await Promise.all(result.extensions.map((extension) => extension.dispose?.()));
		}
	});

	it("revives an extension after its child process exits", async () => {
		const marker = path.join(os.tmpdir(), `pi-extension-host-revive-${Date.now()}.marker`);
		const file = path.join(os.tmpdir(), `pi-extension-host-revive-${Date.now()}.mjs`);
		fs.writeFileSync(
			file,
			`import { existsSync, writeFileSync } from "node:fs";
export default (pi) => {
	pi.registerCommand("revived", { description: "revived", handler: async () => {} });
	if (!existsSync(${JSON.stringify(marker)})) {
		writeFileSync(${JSON.stringify(marker)}, "1");
		setTimeout(() => process.exit(31), 25);
	}
};`,
		);
		tempFiles.push(marker, file);

		const result = await loadExtensions([file], os.tmpdir());
		try {
			const firstCommand = result.extensions[0]?.commands.get("revived");
			const deadline = Date.now() + 1_000;
			let revivedCommand = firstCommand;
			while ((revivedCommand === undefined || revivedCommand === firstCommand) && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 25));
				revivedCommand = result.extensions[0]?.commands.get("revived");
			}
			expect(revivedCommand).toBeDefined();
			expect(revivedCommand).not.toBe(firstCommand);
		} finally {
			await Promise.all(result.extensions.map((extension) => extension.dispose?.()));
		}
	});

	it("runs a standalone inline factory in a child process", async () => {
		const runtime = createExtensionRuntime();
		const parentPid = process.pid;
		const factory = Function(
			`return (pi) => pi.registerFlag("child", { type: "boolean", default: process.pid !== ${parentPid} })`,
		)() as ExtensionFactory;
		const extension = await loadExtensionFromFactory(
			factory,
			os.tmpdir(),
			createEventBus(),
			runtime,
			"<inline:child>",
		);
		try {
			expect(extension.path).toBe("<inline:child>");
			expect(runtime.flagValues.get("child")).toBe(true);
		} finally {
			await extension.dispose?.();
		}
	});

	it("rejects an inline factory closure instead of running it in the parent", async () => {
		const captured = true;
		const factory: ExtensionFactory = (pi) => pi.registerFlag("captured", { type: "boolean", default: captured });
		const runtime = createExtensionRuntime();

		await expect(
			loadExtensionFromFactory(factory, os.tmpdir(), createEventBus(), runtime, "<inline:closure>"),
		).rejects.toThrow("captured is not defined");
		expect(runtime.flagValues.has("captured")).toBe(false);
	});

	it("does not bring down the parent when an inline factory crashes", async () => {
		const factory = Function("return (pi) => process.exit(37)")() as ExtensionFactory;
		await expect(
			loadExtensionFromFactory(factory, os.tmpdir(), createEventBus(), createExtensionRuntime(), "<inline:crash>"),
		).rejects.toThrow("code 37");
		expect(process.pid).toBeGreaterThan(0);
	});
});
