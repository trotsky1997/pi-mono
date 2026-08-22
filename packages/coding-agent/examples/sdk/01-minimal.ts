import { createRuntime } from "@earendil-works/pi-coding-agent";

const runtime = await createRuntime();
const unsubscribe = runtime.subscribe((update) => {
	if (update.type === "progress" && update.progress.type === "model_delta" && update.progress.kind === "text") {
		process.stdout.write(update.progress.delta);
	}
});

try {
	await runtime.dispatch({
		type: "prompt",
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: "What files are in the current directory?" }],
				timestamp: Date.now(),
			},
		],
	});
	console.log();
} finally {
	unsubscribe();
	await runtime.close();
}
