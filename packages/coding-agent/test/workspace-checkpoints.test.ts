import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { AtomicTransaction, executeAtomic } from "../src/core/transaction.ts";
import { type WorkspaceHead, WorkspaceCheckpointStore } from "../src/core/workspace-checkpoints.ts";
import { createHarness, getRuntimeMessages } from "./suite/harness.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

async function initialize(
	store: WorkspaceCheckpointStore,
	head: WorkspaceHead,
	history: readonly WorkspaceHead[] = [],
): Promise<WorkspaceHead | undefined> {
	let recovered: WorkspaceHead | undefined;
	await store.initialize([...history, head], (next) => {
		recovered = next;
	});
	return recovered;
}

async function capture(store: WorkspaceCheckpointStore, contextEntryId: string): Promise<string> {
	const prepared = await store.prepareCaptureCurrent(contextEntryId);
	await executeAtomic(prepared.operation);
	return prepared.checkpointId;
}

async function runCrashFixture(
	cwd: string,
	storeDir: string,
	mode?: "capture",
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
	const fixture = fileURLToPath(new URL("./fixtures/workspace-checkpoint-crash.ts", import.meta.url));
	const child = spawn(process.execPath, mode ? [fixture, cwd, storeDir, mode] : [fixture, cwd, storeDir], {
		stdio: ["ignore", "ignore", "pipe"],
	});
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
		child.once("exit", (code, signal) => resolve({ code, signal }));
	});
	return { ...exit, stderr };
}

describe("WorkspaceCheckpointStore", () => {
	it("rejects captures that exceed the CAS limit without leaving blobs", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-checkpoint-limit-"));
		const cwd = join(root, "workspace");
		const storeDir = join(root, "store");
		await mkdir(cwd);
		try {
			await writeFile(join(cwd, "state.txt"), "four");
			const store = new WorkspaceCheckpointStore(cwd, storeDir, [], 3);
			await initialize(store, { contextEntryId: "a", workspaceCheckpointId: null });
			const prepared = await store.prepareCaptureCurrent("a");
			await expect(executeAtomic(prepared.operation)).rejects.toThrow(
				"Workspace checkpoint storage limit exceeded: 4 > 3 bytes",
			);
			expect(await readdir(join(storeDir, "blobs"))).toEqual([]);
			expect(await readdir(join(storeDir, "records"))).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("removes unreachable CAS blobs during initialization", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-checkpoint-gc-"));
		const cwd = join(root, "workspace");
		const storeDir = join(root, "store");
		await mkdir(cwd);
		try {
			await writeFile(join(cwd, "state.txt"), "state");
			const initial = new WorkspaceCheckpointStore(cwd, storeDir);
			await initialize(initial, { contextEntryId: "a", workspaceCheckpointId: null });
			await capture(initial, "a");
			const orphan = join(storeDir, "blobs", "a".repeat(64));
			await writeFile(orphan, "orphan");

			const resumed = new WorkspaceCheckpointStore(cwd, storeDir);
			await initialize(resumed, { contextEntryId: "a", workspaceCheckpointId: "a" });
			expect(existsSync(orphan)).toBe(false);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("recovers after a process is killed during navigation", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-checkpoint-kill-"));
		const cwd = join(root, "workspace");
		const storeDir = join(root, "store");
		await mkdir(cwd);
		const file = join(cwd, "state.txt");
		try {
			await writeFile(file, "source");
			const initial = new WorkspaceCheckpointStore(cwd, storeDir);
			await initialize(initial, { contextEntryId: "a", workspaceCheckpointId: null });
			await capture(initial, "a");
			await writeFile(file, "unfinished branch");

			const { stderr, ...exit } = await runCrashFixture(cwd, storeDir);
			expect(exit, stderr).toEqual({ code: null, signal: "SIGKILL" });
			expect(await readFile(file, "utf8")).toBe("source");

			const recovered = new WorkspaceCheckpointStore(cwd, storeDir);
			expect(await initialize(recovered, { contextEntryId: "b", workspaceCheckpointId: "a" })).toMatchObject({
				contextEntryId: "b",
			});
			expect(await readFile(file, "utf8")).toBe("unfinished branch");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 15_000);

	it("rolls a capture forward after the process is killed before head commit", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-checkpoint-capture-kill-"));
		const cwd = join(root, "workspace");
		const storeDir = join(root, "store");
		await mkdir(cwd);
		const file = join(cwd, "state.txt");
		try {
			await writeFile(file, "source");
			const initial = new WorkspaceCheckpointStore(cwd, storeDir);
			await initialize(initial, { contextEntryId: "a", workspaceCheckpointId: null });
			await capture(initial, "a");
			await writeFile(file, "captured");

			const { stderr, ...exit } = await runCrashFixture(cwd, storeDir, "capture");
			expect(exit, stderr).toEqual({ code: null, signal: "SIGKILL" });
			await writeFile(file, "later corruption");

			const recovered = new WorkspaceCheckpointStore(cwd, storeDir);
			const recoveredHead = await initialize(recovered, { contextEntryId: "b", workspaceCheckpointId: "a" }, [
				{ contextEntryId: "a", workspaceCheckpointId: "a" },
			]);
			expect(recoveredHead).toMatchObject({ contextEntryId: "b" });
			expect(recoveredHead?.workspaceCheckpointId).not.toBe("a");
			expect(await readFile(file, "utf8")).toBe("captured");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 15_000);

	it("serializes concurrent workspace transactions", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-checkpoint-lock-"));
		const cwd = join(root, "workspace");
		await mkdir(cwd);
		const file = join(cwd, "state.txt");
		try {
			await writeFile(file, "one");
			const storeDir = join(root, "stores", "session");
			const firstStore = new WorkspaceCheckpointStore(cwd, storeDir);
			await initialize(firstStore, { contextEntryId: "a", workspaceCheckpointId: null });
			await capture(firstStore, "a");
			const secondStore = new WorkspaceCheckpointStore(cwd, storeDir);
			await initialize(secondStore, { contextEntryId: "a", workspaceCheckpointId: "a" });
			await writeFile(file, "two");
			const first = await firstStore.prepareNavigation("b", ["a"], "a");
			const second = new AtomicTransaction();
			second.stageOperation((await secondStore.prepareNavigation("b", ["a"], "a")).operation);
			second.stageOperation(await secondStore.prepareNavigationCompletion());

			await first.operation.commit();
			let settled = false;
			const secondCommit = executeAtomic(second).finally(() => {
				settled = true;
			});
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(settled).toBe(false);

			await first.operation.rollback();
			await secondCommit;
			expect(await readFile(file, "utf8")).toBe("one");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("aborts if the workspace changes after preparation", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-checkpoint-race-"));
		const cwd = join(root, "workspace");
		await mkdir(cwd);
		const file = join(cwd, "state.txt");
		try {
			await writeFile(file, "one");
			const store = new WorkspaceCheckpointStore(cwd, join(root, "store"));
			await initialize(store, { contextEntryId: "a", workspaceCheckpointId: null });
			await capture(store, "a");
			const navigation = await store.prepareNavigation("b", ["a"], "a");

			await writeFile(file, "newer edit");
			await expect(executeAtomic(navigation.operation)).rejects.toThrow(
				"Workspace changed while navigation was being prepared",
			);
			expect(await readFile(file, "utf8")).toBe("newer edit");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("switches symbolic links without following them", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-checkpoint-symlink-"));
		const cwd = join(root, "workspace");
		const storeDir = join(root, "store");
		await mkdir(cwd);
		try {
			await writeFile(join(cwd, "one.txt"), "one");
			await writeFile(join(cwd, "two.txt"), "two");
			await symlink("one.txt", join(cwd, "active.txt"));
			const store = new WorkspaceCheckpointStore(cwd, storeDir);
			await initialize(store, { contextEntryId: "a", workspaceCheckpointId: null });
			await capture(store, "a");

			await unlink(join(cwd, "active.txt"));
			await symlink("two.txt", join(cwd, "active.txt"));
			const transaction = new AtomicTransaction();
			transaction.stageOperation((await store.prepareNavigation("b", ["a"], "a")).operation);
			transaction.stageOperation(await store.prepareNavigationCompletion());
			await executeAtomic(transaction);

			expect(await readlink(join(cwd, "active.txt"))).toBe("one.txt");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("recovers an interrupted navigation from its durable journal", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-checkpoint-recovery-"));
		const cwd = join(root, "workspace");
		const storeDir = join(root, "store");
		await mkdir(cwd);
		const file = join(cwd, "state.txt");
		try {
			await writeFile(file, "source");
			const initial = new WorkspaceCheckpointStore(cwd, storeDir);
			await initialize(initial, { contextEntryId: "a", workspaceCheckpointId: null });
			await capture(initial, "a");

			await writeFile(file, "target branch");
			const interruptedRollback = await initial.prepareNavigation("b", ["a"], "a");
			await interruptedRollback.operation.commit();
			await interruptedRollback.operation.finalize();
			expect(await readFile(file, "utf8")).toBe("source");

			const rolledBack = new WorkspaceCheckpointStore(cwd, storeDir);
			const rolledBackHead = await initialize(
				rolledBack,
				{
					contextEntryId: "b",
					workspaceCheckpointId: "a",
				},
				[{ contextEntryId: "a", workspaceCheckpointId: "a" }],
			);
			expect(rolledBackHead).toMatchObject({ contextEntryId: "b" });
			expect(await readFile(file, "utf8")).toBe("target branch");

			const interruptedCompletion = await rolledBack.prepareNavigation("b", ["a"], "a");
			await interruptedCompletion.operation.commit();
			await interruptedCompletion.operation.finalize();
			const completed = new WorkspaceCheckpointStore(cwd, storeDir);
			expect(await initialize(completed, { contextEntryId: "a", workspaceCheckpointId: "a" })).toMatchObject({
				contextEntryId: "a",
				workspaceCheckpointId: "a",
			});
			expect(await readFile(file, "utf8")).toBe("source");
			const resumed = new WorkspaceCheckpointStore(cwd, storeDir);
			expect(await initialize(resumed, { contextEntryId: "a", workspaceCheckpointId: "a" })).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("switches workspace and context through Runtime navigation", async () => {
		const harness = await createHarness({ workspaceCheckpoints: true });
		const file = join(harness.tempDir, "branch.txt");
		try {
			await writeFile(file, "branch state");
			const user = await harness.runtime.dispatch({ type: "append_message", message: userMsg("branch") });
			const userEntry = user.snapshot.entries.at(-1)!;
			const assistant = await harness.runtime.dispatch({
				type: "append_message",
				message: assistantMsg("reply"),
			});
			const assistantId = assistant.snapshot.entries.at(-1)!.id;
			await harness.session.captureRuntimeWorkspaceHead(harness.runtime, assistantId);

			await harness.session.navigateRuntimeWorkspace(harness.runtime, { targetId: userEntry.parentId });
			expect(existsSync(file)).toBe(false);
			expect(await getRuntimeMessages(harness.runtime)).toEqual([]);

			await harness.session.navigateRuntimeWorkspace(harness.runtime, { targetId: assistantId });
			expect(await readFile(file, "utf8")).toBe("branch state");
			expect(await getRuntimeMessages(harness.runtime)).toHaveLength(2);
		} finally {
			harness.cleanup();
		}
	});

	it("switches branches and rolls the workspace back with the containing transaction", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-checkpoint-"));
		const cwd = join(root, "workspace");
		const storeDir = join(root, "store");
		await mkdir(cwd);
		const file = join(cwd, "state.txt");
		try {
			await writeFile(file, "one");
			const store = new WorkspaceCheckpointStore(cwd, storeDir);
			await initialize(store, { contextEntryId: "a", workspaceCheckpointId: null });
			await capture(store, "a");

			await writeFile(file, "two");
			const first = new AtomicTransaction();
			first.stageOperation((await store.prepareNavigation("b", ["a"], "a")).operation);
			first.stageOperation(await store.prepareNavigationCompletion());
			await executeAtomic(first);
			expect(await readFile(file, "utf8")).toBe("one");

			const second = new AtomicTransaction();
			second.stageOperation((await store.prepareNavigation("a", ["b"], "b")).operation);
			second.stageOperation(await store.prepareNavigationCompletion());
			await executeAtomic(second);
			expect(await readFile(file, "utf8")).toBe("two");

			await writeFile(file, "three");
			const transaction = new AtomicTransaction();
			transaction.stageOperation((await store.prepareNavigation("b", ["a"], "a")).operation);
			transaction.stage(
				() => {
					throw new Error("session mutation failed");
				},
				() => {},
			);
			await expect(transaction.commit()).rejects.toThrow("session mutation failed");
			expect(await readFile(file, "utf8")).toBe("three");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
