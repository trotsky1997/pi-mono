import { describe, expect, it } from "vite-plus/test";
import { AtomicTransaction, executeAtomic } from "../src/core/transaction.ts";

describe("AtomicTransaction", () => {
	it("executeAtomic rolls back a failed single operation", async () => {
		const trace: string[] = [];
		await expect(
			executeAtomic({
				commit: () => {
					trace.push("commit");
					throw new Error("failed");
				},
				rollback: () => {
					trace.push("rollback");
				},
				finalize: () => {
					trace.push("finalize");
				},
			}),
		).rejects.toThrow("failed");
		expect(trace).toEqual(["commit", "rollback"]);
	});

	it("rolls back already committed stages when a later stage fails", async () => {
		const state: string[] = [];
		const transaction = new AtomicTransaction();
		transaction.stage(
			() => {
				state.push("first");
			},
			() => {
				state.pop();
			},
		);
		transaction.stage(
			() => {
				throw new Error("second failed");
			},
			() => undefined,
		);

		await expect(transaction.commit()).rejects.toThrow("second failed");
		expect(state).toEqual([]);
	});

	it("composes child commit and finalization", async () => {
		const trace: string[] = [];
		const child = new AtomicTransaction();
		child.stage(
			() => {
				trace.push("child commit");
			},
			() => {
				trace.push("child rollback");
			},
			() => {
				trace.push("child finalize");
			},
		);
		const parent = new AtomicTransaction();
		parent.stage(
			() => {
				trace.push("parent commit");
			},
			() => {
				trace.push("parent rollback");
			},
			() => {
				trace.push("parent finalize");
			},
		);
		parent.stageOperation(child);

		await executeAtomic(parent);

		expect(trace).toEqual(["parent commit", "child commit", "parent finalize", "child finalize"]);
		await expect(parent.rollback()).rejects.toThrow("Cannot roll back a finalized transaction");
	});

	it("rolls back in reverse order and never rolls back finalized state", async () => {
		const rollbackTrace: string[] = [];
		const failed = new AtomicTransaction();
		failed.stage(
			() => {},
			() => {
				rollbackTrace.push("first");
			},
		);
		failed.stage(
			() => {
				throw new Error("commit failed");
			},
			() => {
				rollbackTrace.push("second");
			},
		);
		await expect(failed.commit()).rejects.toThrow("commit failed");
		expect(rollbackTrace).toEqual(["second", "first"]);

		const finalized = new AtomicTransaction();
		const finalizeTrace: string[] = [];
		finalized.stage(
			() => {},
			() => {
				throw new Error("must not roll back");
			},
			() => {
				finalizeTrace.push("first");
				throw new Error("cleanup failed");
			},
		);
		finalized.stage(
			() => {},
			() => {},
			() => {
				finalizeTrace.push("second");
			},
		);
		await finalized.commit();
		await expect(finalized.finalize()).rejects.toThrow("Transaction finalization failed");
		expect(finalizeTrace).toEqual(["first", "second"]);
		await expect(finalized.rollback()).rejects.toThrow("Cannot roll back a finalized transaction");
	});
});
