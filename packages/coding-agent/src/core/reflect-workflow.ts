import { createHostedRegistration, ReflectResourceHost } from "./reflect-resource-host.ts";
import type { ReflectCallContext, ReflectResourceRegistration } from "./resource-registry.ts";
import { fileURLToPath } from "node:url";

export function createReflectWorkflowResource(): ReflectResourceRegistration {
	let hosted: Promise<ReflectResourceRegistration> | undefined;
	const registration = () =>
		(hosted ??= ReflectResourceHost.create({
			timeoutMs: null,
			module: fileURLToPath(
				new URL(
					import.meta.url.endsWith(".ts") ? "./reflect-workflow-runtime.ts" : "./reflect-workflow-runtime.js",
					import.meta.url,
				),
			),
		}).then(createHostedRegistration));
	return {
		ref: "workflow:current",
		description: "Isolated JavaScript workflow composition over RuntimePort subagents",
		source: "reflect-workflow",
		methods: [
			{
				name: "run",
				description: "Run a workflow script",
				parameters: {
					type: "object",
					properties: { script: { type: "string" }, args: {}, budgetTokens: { type: "number" } },
					required: ["script"],
				},
				capabilities: ["invoke", "write"],
				mutates: true,
				invoke: async (input: unknown, context: ReflectCallContext) => {
					const resource = await registration();
					return await resource.methods[0].invoke(input, context);
				},
			},
		],
		dispose: async () => await (await hosted)?.dispose?.(),
	};
}
