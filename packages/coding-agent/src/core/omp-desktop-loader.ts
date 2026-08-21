import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DesktopSession, DesktopSessionOptions } from "@oh-my-pi/pi-natives";

interface NativeBindings {
	DesktopSession: new (options?: DesktopSessionOptions | null) => DesktopSession;
	__ompInstallTokioRuntime?: () => void;
	[name: string]: unknown;
}

interface PackageMetadata {
	version: string;
}

/** Load the platform leaf directly because the upstream loader uses Bun-only import.meta.dir. */
export function createOmpDesktopSession(options: DesktopSessionOptions): DesktopSession {
	const platformTag = `${process.platform}-${process.arch}`;
	const packageName = `@oh-my-pi/pi-natives-${platformTag}`;
	const workspaceRequire = createRequire(import.meta.url);
	const executableRequire = createRequire(pathToFileURL(join(dirname(process.execPath), "package.json")).href);
	let loader = workspaceRequire;
	try {
		workspaceRequire.resolve(packageName);
	} catch {
		loader = executableRequire;
	}
	const metadata = loader(`${packageName}/package.json`) as PackageMetadata;
	const bindings = loader(packageName) as NativeBindings;
	const sentinel = `__piNativesV${metadata.version.replace(/[^A-Za-z0-9]/g, "_")}`;
	if (typeof bindings[sentinel] !== "function") {
		throw new Error(`OMP native addon version mismatch: expected ${metadata.version}`);
	}
	bindings.__ompInstallTokioRuntime?.();
	return new bindings.DesktopSession(options);
}
