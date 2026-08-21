import { cpSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const platformTag = `${process.platform}-${process.arch}`;
if (!new Set(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]).has(platformTag)) {
	process.exit(0);
}
const packageName = `@oh-my-pi/pi-natives-${platformTag}`;
const source = dirname(require.resolve(`${packageName}/package.json`));
const destination = join(
	dirname(fileURLToPath(import.meta.url)),
	"../dist/node_modules/@oh-my-pi",
	packageName.slice(10),
);
mkdirSync(dirname(destination), { recursive: true });
cpSync(source, destination, { recursive: true });
