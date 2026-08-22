import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	rename,
	rmdir,
	symlink,
	unlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import lockfile from "proper-lockfile";
import type { AtomicOperation } from "./transaction.ts";

export const WORKSPACE_ROOT_ENTRY_ID = "$root";
const IGNORED_DIRECTORIES = new Set([".git", ".pi", "node_modules"]);

interface WorkspaceFile {
	kind: "file" | "symlink";
	path: string;
	hash: string;
	mode: number;
	size: number;
}

interface WorkspaceCheckpoint {
	version: 1;
	id: string;
	treeEntryId: string;
	parentId: string | null;
	files: WorkspaceFile[];
}

interface WorkspaceSnapshot {
	files: WorkspaceFile[];
}

interface NavigationJournal {
	version: 1;
	kind: "navigation";
	phase: "prepared" | "committed";
	sourceId: string;
	targetId: string;
	sourceContextEntryId: string | null;
	targetContextEntryId: string | null;
}

interface CaptureJournal {
	version: 1;
	kind: "capture";
	checkpointId: string;
	contextEntryId: string | null;
}

type WorkspaceJournal = NavigationJournal | CaptureJournal;

export interface WorkspaceHead {
	contextEntryId: string | null;
	workspaceCheckpointId: string | null;
}

export interface PreparedWorkspaceCapture {
	checkpointId: string;
	operation: AtomicOperation<WorkspaceCheckpoint>;
}

export interface PreparedWorkspaceNavigation {
	targetCheckpointId: string;
	operation: AtomicOperation;
}

function hash(content: Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

function sameFiles(left: readonly WorkspaceFile[], right: readonly WorkspaceFile[]): boolean {
	return (
		left.length === right.length &&
		left.every(
			(file, index) =>
				file.kind === right[index].kind &&
				file.path === right[index].path &&
				file.hash === right[index].hash &&
				file.mode === right[index].mode,
		)
	);
}

function isWorkspaceFile(value: unknown): value is WorkspaceFile {
	if (!value || typeof value !== "object") return false;
	const file = value as Record<string, unknown>;
	return (
		(file.kind === "file" || file.kind === "symlink") &&
		typeof file.path === "string" &&
		file.path.length > 0 &&
		!isAbsolute(file.path) &&
		!file.path.includes("\\") &&
		!file.path.split("/").some((part) => part === "" || part === "." || part === "..") &&
		typeof file.hash === "string" &&
		/^[a-f0-9]{64}$/.test(file.hash) &&
		typeof file.mode === "number" &&
		Number.isInteger(file.mode) &&
		file.mode >= 0 &&
		file.mode <= 0o777 &&
		(file.kind === "file" || file.mode === 0) &&
		typeof file.size === "number" &&
		Number.isSafeInteger(file.size) &&
		file.size >= 0
	);
}

function parseCheckpoint(value: unknown): WorkspaceCheckpoint | undefined {
	if (!value || typeof value !== "object") return undefined;
	const checkpoint = value as Record<string, unknown>;
	if (
		checkpoint.version !== 1 ||
		typeof checkpoint.id !== "string" ||
		typeof checkpoint.treeEntryId !== "string" ||
		(checkpoint.parentId !== null && typeof checkpoint.parentId !== "string") ||
		!Array.isArray(checkpoint.files) ||
		!checkpoint.files.every(isWorkspaceFile)
	) {
		return undefined;
	}
	const parsed = checkpoint as unknown as WorkspaceCheckpoint;
	for (let index = 1; index < parsed.files.length; index++) {
		if (parsed.files[index - 1].path >= parsed.files[index].path) return undefined;
	}
	return parsed;
}

function parseWorkspaceJournal(value: unknown): WorkspaceJournal | undefined {
	if (!value || typeof value !== "object") return undefined;
	const journal = value as Record<string, unknown>;
	if (
		journal.version === 1 &&
		journal.kind === "capture" &&
		typeof journal.checkpointId === "string" &&
		(journal.contextEntryId === null || typeof journal.contextEntryId === "string")
	) {
		return journal as unknown as CaptureJournal;
	}
	if (
		journal.version !== 1 ||
		journal.kind !== "navigation" ||
		(journal.phase !== "prepared" && journal.phase !== "committed") ||
		typeof journal.sourceId !== "string" ||
		typeof journal.targetId !== "string" ||
		(journal.sourceContextEntryId !== null && typeof journal.sourceContextEntryId !== "string") ||
		(journal.targetContextEntryId !== null && typeof journal.targetContextEntryId !== "string")
	) {
		return undefined;
	}
	return journal as unknown as NavigationJournal;
}

/** Content-addressed workspace snapshots composed with session tree transactions. */
export class WorkspaceCheckpointStore {
	private readonly cwd: string;
	private readonly directory: string;
	private readonly blobsDirectory: string;
	private readonly recordsDirectory: string;
	private readonly journalPath: string;
	private readonly lockPath: string;
	private readonly excludedDirectories: string[];
	private readonly maxBytes: number;
	private readonly byId = new Map<string, WorkspaceCheckpoint>();
	private readonly byTreeEntryId = new Map<string, WorkspaceCheckpoint>();
	private current: WorkspaceCheckpoint | undefined;
	private releaseLock: (() => Promise<void>) | undefined;
	private lockError: Error | undefined;

	constructor(
		cwd: string,
		directory: string,
		excludedDirectories: readonly string[] = [],
		maxBytes = 5 * 1024 * 1024 * 1024,
	) {
		if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
			throw new Error("Workspace checkpoint limit must be positive");
		this.cwd = resolve(cwd);
		this.directory = resolve(directory);
		this.blobsDirectory = join(this.directory, "blobs");
		this.recordsDirectory = join(this.directory, "records");
		this.journalPath = join(this.directory, "transaction.json");
		this.lockPath = join(dirname(this.directory), ".workspace-locks", hash(Buffer.from(this.cwd)));
		this.maxBytes = maxBytes;
		this.excludedDirectories = [this.directory, ...excludedDirectories.map((path) => resolve(path))].filter(
			(path) => path === this.cwd || path.startsWith(`${this.cwd}${sep}`),
		);
	}

	async initialize(
		heads: readonly WorkspaceHead[],
		recoverHead: (head: WorkspaceHead) => void | Promise<void>,
		options: { prune?: boolean } = {},
	): Promise<void> {
		await mkdir(this.recordsDirectory, { recursive: true, mode: 0o700 });
		await mkdir(this.blobsDirectory, { recursive: true, mode: 0o700 });
		await this.acquireWorkspaceLock();
		try {
			this.byId.clear();
			this.byTreeEntryId.clear();
			this.current = undefined;
			for (const name of await readdir(this.recordsDirectory)) {
				if (!name.endsWith(".json")) continue;
				try {
					const checkpoint = parseCheckpoint(
						JSON.parse(await readFile(join(this.recordsDirectory, name), "utf8")),
					);
					if (!checkpoint) continue;
					this.byId.set(checkpoint.id, checkpoint);
				} catch {
					// An incomplete or manually damaged side record cannot corrupt the session tree.
				}
			}
			const journal = await this.readJson(this.journalPath, parseWorkspaceJournal);
			const retainedCheckpointIds = new Set(
				heads.flatMap((head) => (head.workspaceCheckpointId ? [head.workspaceCheckpointId] : [])),
			);
			if (journal) {
				if (journal.kind === "capture") retainedCheckpointIds.add(journal.checkpointId);
				else {
					retainedCheckpointIds.add(journal.sourceId);
					retainedCheckpointIds.add(journal.targetId);
				}
			}
			let recordsPruned = false;
			if (options.prune !== false) {
				for (const [id] of this.byId) {
					if (retainedCheckpointIds.has(id)) continue;
					await unlink(join(this.recordsDirectory, `${encodeURIComponent(id)}.json`)).catch(() => undefined);
					this.byId.delete(id);
					recordsPruned = true;
				}
			}
			if (recordsPruned) await this.syncDirectory(this.recordsDirectory);
			await this.collectGarbage();
			for (const head of heads) {
				if (!head.workspaceCheckpointId) continue;
				const checkpoint = this.byId.get(head.workspaceCheckpointId);
				if (!checkpoint) throw new Error(`Workspace head checkpoint is missing: ${head.workspaceCheckpointId}`);
				this.byTreeEntryId.set(head.contextEntryId ?? WORKSPACE_ROOT_ENTRY_ID, checkpoint);
			}
			const head = heads.at(-1) ?? { contextEntryId: null, workspaceCheckpointId: null };

			if (journal) {
				if (journal.kind === "capture") {
					const checkpoint = this.byId.get(journal.checkpointId);
					if (!checkpoint) throw new Error(`Workspace recovery checkpoint is missing: ${journal.checkpointId}`);
					await this.apply(checkpoint.files);
					this.current = checkpoint;
					await recoverHead({
						contextEntryId: journal.contextEntryId,
						workspaceCheckpointId: checkpoint.id,
					});
					this.byTreeEntryId.set(journal.contextEntryId ?? WORKSPACE_ROOT_ENTRY_ID, checkpoint);
					await unlink(this.journalPath);
					return;
				}
				const complete =
					journal.phase === "committed" ||
					(head.contextEntryId === journal.targetContextEntryId &&
						head.workspaceCheckpointId === journal.targetId);
				const checkpointId = complete ? journal.targetId : journal.sourceId;
				const checkpoint = this.byId.get(checkpointId);
				if (!checkpoint) throw new Error(`Workspace recovery checkpoint is missing: ${checkpointId}`);
				await this.apply(checkpoint.files);
				this.current = checkpoint;
				await recoverHead({
					contextEntryId: complete ? journal.targetContextEntryId : journal.sourceContextEntryId,
					workspaceCheckpointId: checkpointId,
				});
				this.byTreeEntryId.set(
					(complete ? journal.targetContextEntryId : journal.sourceContextEntryId) ?? WORKSPACE_ROOT_ENTRY_ID,
					checkpoint,
				);
				await unlink(this.journalPath).catch(() => undefined);
				return;
			}

			this.current = head.workspaceCheckpointId ? this.byId.get(head.workspaceCheckpointId) : undefined;
			if (head.workspaceCheckpointId && !this.current) {
				throw new Error(`Workspace head checkpoint is missing: ${head.workspaceCheckpointId}`);
			}
		} finally {
			await this.releaseWorkspaceLock();
		}
	}

	async prepareCaptureCurrent(treeEntryId: string | null): Promise<PreparedWorkspaceCapture> {
		const entryId = treeEntryId ?? WORKSPACE_ROOT_ENTRY_ID;
		const snapshot = await this.scan();
		const existing = this.byTreeEntryId.get(entryId);
		const previous = this.current;
		let journalWritten = false;
		const capture =
			existing && sameFiles(existing.files, snapshot.files)
				? ({
						checkpointId: existing.id,
						operation: {
							commit: () => {
								this.current = existing;
								return existing;
							},
							rollback: () => {
								this.current = previous;
							},
							finalize: () => {},
						},
					} satisfies PreparedWorkspaceCapture)
				: this.prepareCapture(entryId, snapshot, existing !== undefined);
		return {
			checkpointId: capture.checkpointId,
			operation: {
				commit: async () => {
					await this.acquireWorkspaceLock();
					if (!sameFiles(snapshot.files, (await this.scan()).files)) {
						throw new Error("Workspace changed while checkpoint capture was being prepared");
					}
					const checkpoint = await capture.operation.commit();
					await this.writeAtomically(
						this.journalPath,
						Buffer.from(
							JSON.stringify({
								version: 1,
								kind: "capture",
								checkpointId: checkpoint.id,
								contextEntryId: treeEntryId,
							} satisfies CaptureJournal),
						),
						false,
					);
					journalWritten = true;
					return checkpoint;
				},
				rollback: async () => {
					try {
						if (journalWritten) await unlink(this.journalPath).catch(() => undefined);
						await capture.operation.rollback();
					} finally {
						await this.releaseWorkspaceLock();
					}
				},
				finalize: async () => {
					try {
						if (journalWritten) await unlink(this.journalPath);
						await capture.operation.finalize();
					} finally {
						await this.releaseWorkspaceLock();
					}
				},
			},
		};
	}

	async prepareNavigation(
		sourceTreeEntryId: string | null,
		targetBranch: readonly string[],
		targetTreeEntryId: string | null,
	): Promise<PreparedWorkspaceNavigation> {
		const sourceSnapshot = await this.scan();
		const sourceEntryId = sourceTreeEntryId ?? WORKSPACE_ROOT_ENTRY_ID;
		const mappedSource = this.byTreeEntryId.get(sourceEntryId);
		const sourceCapture =
			mappedSource && sameFiles(mappedSource.files, sourceSnapshot.files)
				? {
						checkpointId: mappedSource.id,
						operation: {
							commit: async () => {
								await this.writeSnapshotBlobs(sourceSnapshot);
								return mappedSource;
							},
							rollback: () => {},
							finalize: () => {},
						},
					}
				: this.prepareCapture(sourceEntryId, sourceSnapshot, mappedSource !== undefined);
		const target = targetBranch.map((id) => this.byTreeEntryId.get(id)).find((value) => value !== undefined);
		const targetCheckpointId = target?.id ?? sourceCapture.checkpointId;
		const previous = this.current;
		let workspaceChanged = false;
		let journalWritten = false;

		return {
			targetCheckpointId,
			operation: {
				commit: async () => {
					await this.acquireWorkspaceLock();
					if (!sameFiles(sourceSnapshot.files, (await this.scan()).files)) {
						throw new Error("Workspace changed while navigation was being prepared");
					}
					this.assertWorkspaceLock();
					const sourceCheckpoint = await sourceCapture.operation.commit();
					const targetCheckpoint = target ?? sourceCheckpoint;
					await this.writeAtomically(
						this.journalPath,
						Buffer.from(
							JSON.stringify({
								version: 1,
								kind: "navigation",
								phase: "prepared",
								sourceId: sourceCheckpoint.id,
								targetId: targetCheckpoint.id,
								sourceContextEntryId: sourceTreeEntryId,
								targetContextEntryId: targetTreeEntryId,
							} satisfies NavigationJournal),
						),
						false,
					);
					journalWritten = true;
					if (targetCheckpoint.id !== sourceCheckpoint.id) {
						workspaceChanged = true;
						await this.apply(targetCheckpoint.files);
					}
					this.assertWorkspaceLock();
					this.current = targetCheckpoint;
				},
				rollback: async () => {
					try {
						if (workspaceChanged) await this.apply(sourceSnapshot.files);
						if (journalWritten) await unlink(this.journalPath).catch(() => undefined);
						await sourceCapture.operation.rollback();
						this.current = previous;
					} finally {
						await this.releaseWorkspaceLock();
					}
				},
				finalize: async () => {
					try {
						await sourceCapture.operation.finalize();
					} finally {
						await this.releaseWorkspaceLock();
					}
				},
			},
		};
	}

	async prepareNavigationCompletion(): Promise<AtomicOperation> {
		return {
			commit: async () => {
				this.assertWorkspaceLock();
				const journal = await this.readJson(this.journalPath, parseWorkspaceJournal);
				if (!journal || journal.kind !== "navigation") {
					throw new Error("Workspace navigation journal is missing");
				}
				await this.writeAtomically(
					this.journalPath,
					Buffer.from(JSON.stringify({ ...journal, phase: "committed" } satisfies NavigationJournal)),
					false,
				);
				await unlink(this.journalPath);
				this.assertWorkspaceLock();
			},
			rollback: () => {},
			finalize: () => {},
		};
	}

	private async acquireWorkspaceLock(): Promise<void> {
		if (this.releaseLock) throw new Error(`Workspace transaction is already active: ${this.cwd}`);
		await mkdir(dirname(this.lockPath), { recursive: true, mode: 0o700 });
		this.lockError = undefined;
		this.releaseLock = await lockfile.lock(this.lockPath, {
			realpath: false,
			stale: 5000,
			update: 1000,
			retries: { retries: 120, factor: 1, minTimeout: 50, maxTimeout: 50, randomize: false },
			onCompromised: (error) => {
				this.lockError = error;
			},
		});
	}

	private assertWorkspaceLock(): void {
		if (!this.releaseLock) throw new Error(`Workspace transaction lock is not held: ${this.cwd}`);
		if (this.lockError) throw new Error(`Workspace transaction lock was compromised: ${this.lockError.message}`);
	}

	private async releaseWorkspaceLock(): Promise<void> {
		const release = this.releaseLock;
		this.releaseLock = undefined;
		this.lockError = undefined;
		if (release) await release();
	}

	private prepareCapture(
		treeEntryId: string,
		snapshot: WorkspaceSnapshot,
		detached: boolean,
	): PreparedWorkspaceCapture {
		const id = detached ? `${treeEntryId}~${randomUUID()}` : treeEntryId;
		const checkpoint: WorkspaceCheckpoint = {
			version: 1,
			id,
			treeEntryId,
			parentId: this.current?.id ?? null,
			files: snapshot.files,
		};
		const recordPath = join(this.recordsDirectory, `${encodeURIComponent(id)}.json`);
		const previous = this.current;
		let committed = false;

		return {
			checkpointId: id,
			operation: {
				commit: async () => {
					await this.writeSnapshotBlobs(snapshot);
					await this.writeAtomically(recordPath, Buffer.from(JSON.stringify(checkpoint)), false);
					committed = true;
					this.byId.set(id, checkpoint);
					if (!detached) this.byTreeEntryId.set(treeEntryId, checkpoint);
					this.current = checkpoint;
					return checkpoint;
				},
				rollback: async () => {
					if (committed) {
						await unlink(recordPath).catch(() => undefined);
						this.byId.delete(id);
						if (!detached && this.byTreeEntryId.get(treeEntryId)?.id === id)
							this.byTreeEntryId.delete(treeEntryId);
					}
					await this.collectGarbage();
					this.current = previous;
				},
				finalize: () => {},
			},
		};
	}

	private async readJson<T>(path: string, parse: (value: unknown) => T | undefined): Promise<T | undefined> {
		try {
			const parsed = parse(JSON.parse(await readFile(path, "utf8")));
			if (!parsed) throw new Error(`Invalid workspace transaction record: ${path}`);
			return parsed;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}

	private async writeSnapshotBlobs(snapshot: WorkspaceSnapshot): Promise<void> {
		await this.ensureCapacity(snapshot.files);
		for (const file of snapshot.files) {
			const blobPath = join(this.blobsDirectory, file.hash);
			try {
				if ((await this.hashFile(blobPath)) === file.hash) continue;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			const sourcePath = this.resolveFile(file.path);
			if (file.kind === "symlink") {
				const content = Buffer.from(await readlink(sourcePath));
				if (hash(content) !== file.hash) throw new Error(`Workspace changed while capturing: ${file.path}`);
				await this.writeAtomically(blobPath, content, false);
			} else {
				await this.copyFileAtomically(sourcePath, blobPath, file.hash);
			}
		}
	}

	private async scan(): Promise<WorkspaceSnapshot> {
		const files: WorkspaceFile[] = [];
		const visit = async (directory: string): Promise<void> => {
			const entries = await readdir(directory, { withFileTypes: true });
			entries.sort((left, right) => left.name.localeCompare(right.name));
			for (const entry of entries) {
				const absolutePath = join(directory, entry.name);
				const stats = await lstat(absolutePath);
				const path = relative(this.cwd, absolutePath).split(sep).join("/");
				if (stats.isSymbolicLink()) {
					const content = Buffer.from(await readlink(absolutePath));
					files.push({ kind: "symlink", path, hash: hash(content), mode: 0, size: content.length });
					continue;
				}
				if (stats.isDirectory()) {
					const resolvedPath = resolve(absolutePath);
					const isExcluded = this.excludedDirectories.some(
						(path) => resolvedPath === path || resolvedPath.startsWith(`${path}${sep}`),
					);
					if (!isExcluded && !IGNORED_DIRECTORIES.has(entry.name)) await visit(absolutePath);
					continue;
				}
				if (!stats.isFile()) continue;
				files.push({
					kind: "file",
					path,
					hash: await this.hashFile(absolutePath),
					mode: stats.mode & 0o777,
					size: stats.size,
				});
			}
		};
		await visit(this.cwd);
		return { files };
	}

	private resolveFile(path: string): string {
		const absolutePath = resolve(this.cwd, path);
		const relativePath = relative(this.cwd, absolutePath);
		if (
			relativePath === "" ||
			relativePath === ".." ||
			relativePath.startsWith(`..${sep}`) ||
			isAbsolute(relativePath)
		) {
			throw new Error(`Checkpoint path escapes workspace: ${path}`);
		}
		return absolutePath;
	}

	private async assertSafeParents(path: string): Promise<void> {
		const relativeParent = relative(this.cwd, dirname(path));
		let current = this.cwd;
		for (const part of relativeParent.split(sep).filter(Boolean)) {
			current = join(current, part);
			try {
				const stats = await lstat(current);
				if (stats.isSymbolicLink() || !stats.isDirectory()) {
					throw new Error(`Checkpoint path has unsafe parent: ${relative(this.cwd, current)}`);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				await mkdir(current);
			}
		}
	}

	private async apply(target: readonly WorkspaceFile[]): Promise<void> {
		const current = await this.scan();
		const currentByPath = new Map(current.files.map((file) => [file.path, file]));
		const targetByPath = new Map(target.map((file) => [file.path, file]));
		for (const file of current.files) {
			if (targetByPath.has(file.path)) continue;
			const path = this.resolveFile(file.path);
			await unlink(path);
			let parent = dirname(path);
			while (parent !== this.cwd) {
				try {
					await rmdir(parent);
				} catch {
					break;
				}
				parent = dirname(parent);
			}
		}

		for (const file of target) {
			const path = this.resolveFile(file.path);
			const currentFile = currentByPath.get(file.path);
			if (currentFile?.kind === file.kind && currentFile.hash === file.hash) {
				if (file.kind === "file" && currentFile.mode !== file.mode) await chmod(path, file.mode);
				continue;
			}
			await this.assertSafeParents(path);
			if (file.kind === "symlink") {
				const blob = await readFile(join(this.blobsDirectory, file.hash));
				if (hash(blob) !== file.hash) throw new Error(`Checkpoint blob is corrupt: ${file.hash}`);
				await this.writeSymlinkAtomically(path, blob.toString());
			} else {
				await this.copyFileAtomically(join(this.blobsDirectory, file.hash), path, file.hash);
				await chmod(path, file.mode);
			}
		}
	}

	private async hashFile(path: string): Promise<string> {
		const digest = createHash("sha256");
		for await (const chunk of createReadStream(path)) digest.update(chunk);
		return digest.digest("hex");
	}

	private async ensureCapacity(files: readonly WorkspaceFile[]): Promise<void> {
		const stored = new Map<string, number>();
		let projected = 0;
		for (const entry of await readdir(this.blobsDirectory, { withFileTypes: true })) {
			if (!entry.isFile() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
			const size = (await lstat(join(this.blobsDirectory, entry.name))).size;
			stored.set(entry.name, size);
			projected += size;
		}
		const added = new Set<string>();
		for (const file of files) {
			if (added.has(file.hash)) continue;
			added.add(file.hash);
			projected += file.size - (stored.get(file.hash) ?? 0);
		}
		if (projected > this.maxBytes) {
			throw new Error(`Workspace checkpoint storage limit exceeded: ${projected} > ${this.maxBytes} bytes`);
		}
	}

	private async collectGarbage(): Promise<void> {
		const reachable = new Set<string>();
		for (const checkpoint of this.byId.values()) {
			for (const file of checkpoint.files) reachable.add(file.hash);
		}
		let recordsChanged = false;
		for (const entry of await readdir(this.recordsDirectory, { withFileTypes: true })) {
			if (!entry.isDirectory() && entry.name.endsWith(".tmp")) {
				await unlink(join(this.recordsDirectory, entry.name));
				recordsChanged = true;
			}
		}
		let blobsChanged = false;
		for (const entry of await readdir(this.blobsDirectory, { withFileTypes: true })) {
			if (entry.isDirectory()) continue;
			if (entry.name.endsWith(".tmp") || !reachable.has(entry.name)) {
				await unlink(join(this.blobsDirectory, entry.name));
				blobsChanged = true;
			}
		}
		if (recordsChanged) await this.syncDirectory(this.recordsDirectory);
		if (blobsChanged) await this.syncDirectory(this.blobsDirectory);
	}

	private async copyFileAtomically(sourcePath: string, targetPath: string, expectedHash: string): Promise<void> {
		await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
		const temporaryPath = join(dirname(targetPath), `.${basename(targetPath)}.${randomUUID()}.tmp`);
		try {
			const handle = await open(temporaryPath, "wx", 0o600);
			const digest = createHash("sha256");
			let position = 0;
			try {
				for await (const chunk of createReadStream(sourcePath)) {
					const content = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					digest.update(content);
					let offset = 0;
					while (offset < content.length) {
						const { bytesWritten } = await handle.write(content, offset, content.length - offset, position);
						if (bytesWritten === 0) throw new Error(`Unable to write checkpoint content: ${targetPath}`);
						offset += bytesWritten;
						position += bytesWritten;
					}
				}
				await handle.sync();
			} finally {
				await handle.close();
			}
			const actualHash = digest.digest("hex");
			if (actualHash !== expectedHash) {
				throw new Error(`Checkpoint content changed or is corrupt: ${relative(this.cwd, sourcePath)}`);
			}
			await rename(temporaryPath, targetPath);
			await this.syncDirectory(dirname(targetPath));
		} catch (error) {
			await unlink(temporaryPath).catch(() => undefined);
			throw error;
		}
	}

	private async writeSymlinkAtomically(path: string, target: string): Promise<void> {
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		const temporaryPath = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
		try {
			await symlink(target, temporaryPath);
			await rename(temporaryPath, path);
			await this.syncDirectory(dirname(path));
		} catch (error) {
			await unlink(temporaryPath).catch(() => undefined);
			throw error;
		}
	}

	private async writeAtomically(path: string, content: Buffer, keepExisting: boolean): Promise<void> {
		if (keepExisting) {
			try {
				if ((await readFile(path)).equals(content)) return;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		const temporaryPath = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
		try {
			const handle = await open(temporaryPath, "wx", 0o600);
			try {
				await handle.writeFile(content);
				await handle.sync();
			} finally {
				await handle.close();
			}
			await rename(temporaryPath, path);
			await this.syncDirectory(dirname(path));
		} catch (error) {
			await unlink(temporaryPath).catch(() => undefined);
			throw error;
		}
	}

	private async syncDirectory(path: string): Promise<void> {
		try {
			const handle = await open(path, "r");
			try {
				await handle.sync();
			} finally {
				await handle.close();
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EACCES" && code !== "EINVAL" && code !== "EISDIR" && code !== "EPERM") throw error;
		}
	}
}
