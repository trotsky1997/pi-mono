import { WorkspaceCheckpointStore } from "../../src/core/workspace-checkpoints.ts";

const [cwd, storeDir, mode = "navigation"] = process.argv.slice(2);
if (!cwd || !storeDir) throw new Error("Expected workspace and checkpoint directory");

const store = new WorkspaceCheckpointStore(cwd, storeDir);
await store.initialize(
	[
		{ contextEntryId: "a", workspaceCheckpointId: "a" },
		{ contextEntryId: "b", workspaceCheckpointId: "a" },
	],
	() => {},
);
if (mode === "capture") {
	const capture = await store.prepareCaptureCurrent("b");
	await capture.operation.commit();
	process.kill(process.pid, "SIGKILL");
}
const navigation = await store.prepareNavigation("b", ["a"], "a");
await navigation.operation.commit();
process.kill(process.pid, "SIGKILL");
