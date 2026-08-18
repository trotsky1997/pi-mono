#!/usr/bin/env node

import { execFileSync } from "node:child_process";

const allowed = ["1", "true", "yes"].includes(process.env.PI_ALLOW_LOCKFILE_CHANGE);
const stagedFiles = execFileSync("git", ["diff", "--cached", "--name-only"], { encoding: "utf8" })
	.split("\n")
	.map((line) => line.trim());

if (!stagedFiles.includes("pnpm-lock.yaml")) {
	process.exit(0);
}

if (allowed) {
	console.error("pnpm-lock.yaml is staged; PI_ALLOW_LOCKFILE_CHANGE is set, allowing commit.");
	process.exit(0);
}

console.error("pnpm-lock.yaml is staged.");
console.error("Review dependency changes before committing, then use:");
console.error("  PI_ALLOW_LOCKFILE_CHANGE=1 git commit ...");
process.exit(1);
