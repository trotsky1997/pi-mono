import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import chalk from "chalk";

const HELP = `${chalk.bold("pi web")} - local browser UI for Pi

${chalk.bold("Usage:")}
  pi web [--port <port>] [--hostname <host>] [--no-open]

${chalk.bold("Environment Variables:")}
  PORT                  Server port (default: 30141)
  PI_WEB_HOSTNAME       Bind hostname (default: 127.0.0.1)
  PI_WEB_NO_OPEN        Disable automatic browser opening
  PI_WEB_ALLOWED_HOSTS  Additional accepted hostnames
  PI_WEB_PASSWORD       Enable HTTP Basic Auth with username pi`;

export async function runWebCommand(args: string[]): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		console.log(HELP);
		return 0;
	}
	let entrypoint: string;
	try {
		const packageJson = createRequire(import.meta.url).resolve("@agegr/pi-web/package.json");
		entrypoint = join(dirname(packageJson), "bin", "pi-web.js");
	} catch (error) {
		throw new Error("Pi Web runtime is not installed with this Pi distribution", { cause: error });
	}
	return await new Promise<number>((resolve, reject) => {
		const child = spawn(process.execPath, [entrypoint, ...args], { stdio: "inherit" });
		child.once("error", reject);
		child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
	});
}
