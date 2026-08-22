/**
 * Entry bookmarking example.
 *
 * Shows setLabel to mark entries with labels for easy navigation in /tree.
 * Labels appear in the tree view and help you find important points.
 *
 * Usage: /bookmark [label] - bookmark the last assistant message
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("bookmark", {
		description: "Bookmark last message (usage: /bookmark [label])",
		handler: async (args, ctx) => {
			const label = args.trim() || `bookmark-${Date.now()}`;

			// Find the last assistant message entry
			const entries = ctx.getSessionSnapshot().entries;
			for (let i = entries.length - 1; i >= 0; i--) {
				const entry = entries[i];
				if (entry.type === "message" && entry.message.role === "assistant") {
					pi.setLabel(entry.id, label);
					ctx.ui.notify(`Bookmarked as: ${label}`, "info");
					return;
				}
			}

			ctx.ui.notify("No assistant message to bookmark", "warning");
		},
	});

	// Remove bookmark
	pi.registerCommand("unbookmark", {
		description: "Remove bookmark from last labeled entry",
		handler: async (_args, ctx) => {
			const entries = ctx.getSessionSnapshot().entries;
			for (let i = entries.length - 1; i >= 0; i--) {
				const entry = entries[i];
				const labelEntry = [...entries]
					.reverse()
					.find(
						(candidate) =>
							candidate.type === "custom" &&
							(candidate.customType === "runtime.label" || candidate.customType === "legacy.label") &&
							typeof candidate.data === "object" &&
							candidate.data !== null &&
							"targetId" in candidate.data &&
							candidate.data.targetId === entry.id,
					);
				const label =
					labelEntry?.type === "custom" &&
					typeof labelEntry.data === "object" &&
					labelEntry.data !== null &&
					"label" in labelEntry.data &&
					typeof labelEntry.data.label === "string"
						? labelEntry.data.label
						: undefined;
				if (label) {
					pi.setLabel(entry.id, undefined);
					ctx.ui.notify(`Removed bookmark: ${label}`, "info");
					return;
				}
			}
			ctx.ui.notify("No bookmarked entry found", "warning");
		},
	});
}
