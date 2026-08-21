export interface AtomicOperation<TResult = void> {
	commit(): TResult | Promise<TResult>;
	rollback(): void | Promise<void>;
	finalize(): void | Promise<void>;
}

interface TransactionStage {
	commit: () => void | Promise<void>;
	rollback: () => void | Promise<void>;
	finalize: () => void | Promise<void>;
}

/** Composes prepared operations into one atomic state transition. */
export class AtomicTransaction implements AtomicOperation {
	private readonly operations: TransactionStage[] = [];
	private state: "open" | "committed" | "rolled_back" | "finalized" = "open";

	stage(
		commit: () => void | Promise<void>,
		rollback: () => void | Promise<void>,
		finalize: () => void | Promise<void> = () => {},
	): void {
		if (this.state !== "open") throw new Error("Cannot stage an operation after transaction completion");
		this.operations.push({ commit, rollback, finalize });
	}

	stageOperation(operation: AtomicOperation<unknown>): void {
		this.stage(
			async () => {
				await operation.commit();
			},
			() => operation.rollback(),
			() => operation.finalize(),
		);
	}

	async commit(): Promise<void> {
		if (this.state === "committed") return;
		if (this.state !== "open") throw new Error(`Cannot commit a ${this.state} transaction`);
		const applied: TransactionStage[] = [];
		try {
			for (const operation of this.operations) {
				// The operation may mutate state before throwing. Roll it back too.
				applied.push(operation);
				await operation.commit();
			}
			this.state = "committed";
		} catch (error) {
			this.state = "rolled_back";
			const rollbackErrors: unknown[] = [];
			for (const operation of applied.reverse()) {
				try {
					await operation.rollback();
				} catch (rollbackError) {
					rollbackErrors.push(rollbackError);
				}
			}
			this.operations.length = 0;
			if (rollbackErrors.length > 0) {
				throw new AggregateError([error, ...rollbackErrors], "Transaction commit and rollback failed");
			}
			throw error;
		}
	}

	async rollback(): Promise<void> {
		if (this.state === "rolled_back") return;
		if (this.state === "finalized") throw new Error("Cannot roll back a finalized transaction");
		this.state = "rolled_back";
		const errors: unknown[] = [];
		for (const operation of [...this.operations].reverse()) {
			try {
				await operation.rollback();
			} catch (error) {
				errors.push(error);
			}
		}
		this.operations.length = 0;
		if (errors.length > 0) throw new AggregateError(errors, "Transaction rollback failed");
	}

	async finalize(): Promise<void> {
		if (this.state === "finalized") return;
		if (this.state !== "committed") throw new Error(`Cannot finalize a ${this.state} transaction`);
		this.state = "finalized";
		const errors: unknown[] = [];
		for (const operation of this.operations) {
			try {
				await operation.finalize();
			} catch (error) {
				errors.push(error);
			}
		}
		this.operations.length = 0;
		if (errors.length > 0) throw new AggregateError(errors, "Transaction finalization failed");
	}
}

export async function executeAtomic<TResult>(operation: AtomicOperation<TResult>): Promise<TResult> {
	let result: TResult;
	try {
		result = await operation.commit();
	} catch (error) {
		try {
			await operation.rollback();
		} catch (rollbackError) {
			throw new AggregateError([error, rollbackError], "Atomic operation commit and rollback failed");
		}
		throw error;
	}
	await operation.finalize();
	return result;
}
