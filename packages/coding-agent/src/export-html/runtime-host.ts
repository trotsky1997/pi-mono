import type { RuntimeHost } from "../core/runtime-host.ts";
import { theme } from "../modes/interactive/theme/theme.ts";
import { exportRuntimeSnapshotToHtml } from "./index.ts";
import { createToolHtmlRenderer } from "./tool-renderer.ts";

export function exportRuntimeHostToHtml(runtime: RuntimeHost, outputPath?: string): Promise<string> {
	return runtime.runtime.snapshot().then((snapshot) => {
		const tools = snapshot.state.activeTools.flatMap((name) => {
			const definition = runtime.getToolDefinition(name);
			return definition
				? [{ name: definition.name, description: definition.description, parameters: definition.parameters }]
				: [];
		});
		return exportRuntimeSnapshotToHtml(
			snapshot,
			{ id: runtime.sessionId, cwd: runtime.cwd, file: runtime.sessionFile },
			tools,
			{
				outputPath,
				toolRenderer: createToolHtmlRenderer({
					getToolDefinition: (name) => runtime.getToolDefinition(name),
					theme,
					cwd: runtime.cwd,
				}),
			},
		);
	});
}
