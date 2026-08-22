import { afterEach, describe, expect, it } from "vite-plus/test";
import { createReflectWorkflowResource } from "../src/core/reflect-workflow.ts";

describe("reflect workflow", () => {
	let resource: ReturnType<typeof createReflectWorkflowResource> | undefined;

	afterEach(async () => {
		await resource?.dispose?.();
		resource = undefined;
	});

	it("runs the DSL without requiring an agent endpoint", async () => {
		resource = createReflectWorkflowResource();
		const result = await resource.methods[0].invoke(
			{
				script: 'phase("scan"); log("ok"); return { value: args.value, remaining: budget.remaining() };',
				args: { value: 7 },
				budgetTokens: 10,
			},
			{
				actor: "human",
				interface: "cli",
				realm: "isolated",
				capabilities: new Set(["invoke", "write"]),
			},
		);

		expect(result).toEqual({
			value: { value: 7, remaining: 10 },
			spent: 0,
			phases: ["scan"],
			logs: ["ok"],
		});
	});

	it("keeps host constructors out of the workflow context", async () => {
		resource = createReflectWorkflowResource();
		for (const script of [
			"return phase.constructor('return process')()",
			"return args.constructor.constructor('return process')()",
		]) {
			await expect(
				resource.methods[0].invoke(
					{ script, args: {} },
					{
						actor: "human",
						interface: "cli",
						realm: "isolated",
						capabilities: new Set(["invoke", "write"]),
					},
				),
			).rejects.toThrow("Code generation from strings disallowed");
		}
	});
});
