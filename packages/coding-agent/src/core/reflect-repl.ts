import { createHostedRegistration, ReflectResourceHost } from "./reflect-resource-host.ts";
import type { ReflectCallContext, ReflectResourceRegistration } from "./resource-registry.ts";

export function createReflectReplResource(): ReflectResourceRegistration {
	let hosted: Promise<ReflectResourceRegistration> | undefined;
	const registration = () =>
		(hosted ??= ReflectResourceHost.create({ builtin: "repl" }).then(createHostedRegistration));
	const invoke = async (method: string, input: unknown, context: ReflectCallContext): Promise<unknown> => {
		const resource = await registration();
		return await resource.methods.find((candidate) => candidate.name === method)!.invoke(input, context);
	};
	return {
		ref: "repl:current",
		description: "Session-scoped isolated JavaScript composition environment",
		source: "reflect-repl",
		methods: [
			{
				name: "eval",
				description: "Compose reflected resource calls with persistent state",
				parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
				capabilities: ["invoke"],
				invoke: async (input, context) => await invoke("eval", input, context),
			},
			{
				name: "inspect",
				description: "List persistent REPL state keys",
				capabilities: ["read"],
				invoke: async (input, context) => await invoke("inspect", input, context),
			},
			{
				name: "reset",
				description: "Clear persistent REPL state",
				capabilities: ["write"],
				mutates: true,
				invoke: async (input, context) => await invoke("reset", input, context),
			},
		],
		dispose: async () => await (await hosted)?.dispose?.(),
	};
}
