/** A small rollback-first transaction for composing runtime resource changes. */
export class AtomicTransaction {
	private readonly operations: Array<{ commit: () => void | Promise<void>; rollback: () => void | Promise<void> }> =
		[];
	private state: "open" | "committed" | "rolled_back" = "open";

	stage(commit: () => void | Promise<void>, rollback: () => void | Promise<void>): void {
		if (this.state !== "open") throw new Error("Cannot stage an operation after transaction completion");
		this.operations.push({ commit, rollback });
	}

	async commit(): Promise<void> {
		if (this.state === "committed") return;
		if (this.state === "rolled_back") throw new Error("Cannot commit a rolled back transaction");
		const applied: typeof this.operations = [];
		try {
			for (const operation of this.operations) {
				// The operation may mutate state before throwing. Roll it back too.
				applied.push(operation);
				await operation.commit();
			}
			this.state = "committed";
		} catch (error) {
			this.state = "rolled_back";
			for (const operation of applied.reverse()) await operation.rollback();
			throw error;
		}
	}

	async rollback(): Promise<void> {
		if (this.state !== "open") return;
		this.state = "rolled_back";
		for (const operation of [...this.operations].reverse()) await operation.rollback();
		this.operations.length = 0;
	}
}
