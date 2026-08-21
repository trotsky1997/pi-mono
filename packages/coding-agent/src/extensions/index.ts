import { fileURLToPath } from "node:url";
import type { InlineExtension } from "../core/extensions/types.ts";

const llamaExtensionPath = fileURLToPath(
	new URL(import.meta.url.endsWith(".ts") ? "./llama/index.ts" : "./llama/index.js", import.meta.url),
);

export const builtInExtensions: InlineExtension[] = [{ name: "llama.cpp", path: llamaExtensionPath, hidden: true }];
