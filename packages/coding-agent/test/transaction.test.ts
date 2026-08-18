import { describe, expect, it } from "vite-plus/test";
import { AtomicTransaction } from "../src/core/transaction.ts";

describe("AtomicTransaction", () => {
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
});
