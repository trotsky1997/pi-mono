import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CONFIG_DIR_NAME } from "../config.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";

export type { ResourceCollision, ResourceDiagnostic } from "./diagnostics.ts";

import { canonicalizePath, isLocalPath, resolvePath } from "../utils/paths.ts";
import { createEventBus, type EventBus } from "./event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory, loadExtensionsCached } from "./extensions/loader.ts";
import type { Extension, ExtensionRuntime, InlineExtension, LoadExtensionsResult } from "./extensions/types.ts";
import { DefaultPackageManager, type PathMetadata, type ResolvedResource } from "./package-manager.ts";
import { ProjectTrustStore } from "./trust-manager.ts";
import { SettingsManager, type Settings } from "./settings-manager.ts";
import type { Skill } from "./skills.ts";
import { loadSkills, parseSkillContent } from "./skills.ts";
import { createSourceInfo, type SourceInfo } from "./source-info.ts";
import { resetTimings } from "./timings.ts";
import { type AtomicOperation, AtomicTransaction, executeAtomic } from "./transaction.ts";
import { closeWatcher, watchWithErrorHandler } from "../utils/fs-watch.ts";

export interface ResourceExtensionPaths {
	skillPaths?: Array<{ path: string; metadata: PathMetadata }>;
}

export interface ResourceLoaderReloadOptions {
	resolveProjectTrust?: (input: { extensionsResult: LoadExtensionsResult }) => Promise<boolean>;
	projectTrusted?: boolean;
}

export type ResourceChangeKind =
	| "extension"
	| "skill"
	| "system-prompt"
	| "keybindings"
	| "settings"
	| "models"
	| "auth"
	| "trust";

export interface ResourceChange {
	path: string;
	kind: ResourceChangeKind;
}

export interface ResourceLoadTransaction extends AtomicOperation {
	/** Settings-only changes can request a narrower extension-runtime rebuild. */
	reloadMode?: "partial" | "extensions";
	changedSettings?: readonly (keyof Settings)[];
}

export interface ResourceLoader {
	getExtensions(): LoadExtensionsResult;
	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
	getSystemPrompt(): string | undefined;
	getSystemPromptSource(): { path: string } | undefined;
	getAppendSystemPrompt(): string[];
	getAppendSystemPromptSources(): Array<{ path: string }>;
	getSavedProjectTrust?(): boolean | null;
	extendResources(paths: ResourceExtensionPaths): void;
	prepareLoad?(options?: ResourceLoaderReloadOptions): Promise<ResourceLoadTransaction>;
	prepareExtensionsReload(kinds?: readonly ResourceChangeKind[]): Promise<ResourceLoadTransaction>;
	prepareProjectTrustReload(trusted: boolean, kinds?: readonly ResourceChangeKind[]): Promise<ResourceLoadTransaction>;
	prepareSkillReplace(name: string, content: string): Promise<ResourceLoadTransaction>;
	prepareResourceReload(kinds: readonly ResourceChangeKind[]): Promise<ResourceLoadTransaction>;
	prepareReload(options?: ResourceLoaderReloadOptions): Promise<ResourceLoadTransaction>;
	prepareUnload?(): Promise<ResourceLoadTransaction>;
	load?(options?: ResourceLoaderReloadOptions): Promise<void>;
	unload?(): Promise<void>;
	reload(options?: ResourceLoaderReloadOptions): Promise<void>;
	watchResources?(onChange: (changes: ResourceChange[]) => void): () => void;
}

const SETTINGS_REQUIRING_EXTENSION_RELOAD: readonly (keyof Settings)[] = ["packages", "extensions"];

function settingsRequireExtensionReload(previous: Settings, next: Settings): boolean {
	return SETTINGS_REQUIRING_EXTENSION_RELOAD.some((key) => !isDeepStrictEqual(previous[key], next[key]));
}

function changedSettings(previous: Settings, next: Settings): (keyof Settings)[] {
	const keys = new Set<keyof Settings>([
		...(Object.keys(previous) as (keyof Settings)[]),
		...(Object.keys(next) as (keyof Settings)[]),
	]);
	return [...keys].filter((key) => !isDeepStrictEqual(previous[key], next[key]));
}

function resolvePromptInput(input: string | undefined, description: string): string | undefined {
	if (!input) {
		return undefined;
	}

	if (existsSync(input)) {
		try {
			return readFileSync(input, "utf-8");
		} catch (error) {
			throw new Error(`Could not read ${description} file ${input}`, { cause: error });
		}
	}

	return input;
}

export interface DefaultResourceLoaderOptions {
	cwd: string;
	agentDir: string;
	settingsManager?: SettingsManager;
	eventBus?: EventBus;
	additionalExtensionPaths?: string[];
	additionalSkillPaths?: string[];
	extensionFactories?: InlineExtension[];
	noExtensions?: boolean;
	noSkills?: boolean;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	systemPromptOverride?: (base: string | undefined) => string | undefined;
	appendSystemPromptOverride?: (base: string[]) => string[];
}

interface ResourceLoaderState {
	extensionsResult: LoadExtensionsResult;
	skills: Skill[];
	skillDiagnostics: ResourceDiagnostic[];
	systemPrompt: string | undefined;
	systemPromptSourcePath: string | undefined;
	appendSystemPrompt: string[];
	appendSystemPromptSourcePaths: string[];
	lastSkillPaths: string[];
	baseSkillPaths: string[];
	extensionSkillPaths: Set<string>;
	extensionSkillSourceInfos: Map<string, SourceInfo>;
	resourceMetadataByPath: Map<string, PathMetadata>;
	loaded: boolean;
}

export class DefaultResourceLoader implements ResourceLoader {
	private cwd: string;
	private agentDir: string;
	private settingsManager: SettingsManager;
	private eventBus: EventBus;
	private packageManager: DefaultPackageManager;
	private additionalExtensionPaths: string[];
	private additionalSkillPaths: string[];
	private extensionFactories: InlineExtension[];
	private noExtensions: boolean;
	private noSkills: boolean;
	private systemPromptSource?: string;
	private appendSystemPromptSource?: string[];
	private extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	private skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	private systemPromptOverride?: (base: string | undefined) => string | undefined;
	private appendSystemPromptOverride?: (base: string[]) => string[];

	private extensionsResult: LoadExtensionsResult;
	private skills: Skill[];
	private skillDiagnostics: ResourceDiagnostic[];
	private systemPrompt?: string;
	private systemPromptSourcePath?: string;
	private appendSystemPrompt: string[];
	private appendSystemPromptSourcePaths: string[];
	private lastSkillPaths: string[];
	private baseSkillPaths: string[];
	private extensionSkillPaths: Set<string>;
	private extensionSkillSourceInfos: Map<string, SourceInfo>;
	private resourceMetadataByPath: Map<string, PathMetadata>;
	private loaded: boolean;

	constructor(options: DefaultResourceLoaderOptions) {
		this.cwd = resolvePath(options.cwd);
		this.agentDir = resolvePath(options.agentDir);
		this.settingsManager = options.settingsManager ?? SettingsManager.create(this.cwd, this.agentDir);
		this.eventBus = options.eventBus ?? createEventBus();
		this.packageManager = new DefaultPackageManager({
			cwd: this.cwd,
			agentDir: this.agentDir,
			settingsManager: this.settingsManager,
		});
		this.additionalExtensionPaths = options.additionalExtensionPaths ?? [];
		this.additionalSkillPaths = options.additionalSkillPaths ?? [];
		this.extensionFactories = options.extensionFactories ?? [];
		this.noExtensions = options.noExtensions ?? false;
		this.noSkills = options.noSkills ?? false;
		this.systemPromptSource = options.systemPrompt;
		this.appendSystemPromptSource = options.appendSystemPrompt;
		this.extensionsOverride = options.extensionsOverride;
		this.skillsOverride = options.skillsOverride;
		this.systemPromptOverride = options.systemPromptOverride;
		this.appendSystemPromptOverride = options.appendSystemPromptOverride;

		this.extensionsResult = { extensions: [], errors: [], runtime: createExtensionRuntime() };
		this.skills = [];
		this.skillDiagnostics = [];
		this.appendSystemPrompt = [];
		this.appendSystemPromptSourcePaths = [];
		this.lastSkillPaths = [];
		this.baseSkillPaths = [];
		this.extensionSkillPaths = new Set();
		this.extensionSkillSourceInfos = new Map();
		this.resourceMetadataByPath = new Map();
		this.loaded = false;
	}

	getExtensions(): LoadExtensionsResult {
		return this.extensionsResult;
	}

	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
		return { skills: this.skills, diagnostics: this.skillDiagnostics };
	}

	getSystemPrompt(): string | undefined {
		return this.systemPrompt;
	}

	getSystemPromptSource(): { path: string } | undefined {
		return this.systemPromptSourcePath ? { path: this.systemPromptSourcePath } : undefined;
	}

	getAppendSystemPrompt(): string[] {
		return this.appendSystemPrompt;
	}

	getAppendSystemPromptSources(): Array<{ path: string }> {
		return this.appendSystemPromptSourcePaths.map((path) => ({ path }));
	}

	getSavedProjectTrust(): boolean | null {
		return new ProjectTrustStore(this.agentDir).get(this.cwd);
	}

	extendResources(paths: ResourceExtensionPaths): void {
		const skillPaths = this.normalizeExtensionPaths(paths.skillPaths ?? []);

		for (const entry of skillPaths) {
			this.extensionSkillPaths.add(entry.path);
			this.extensionSkillSourceInfos.set(entry.path, createSourceInfo(entry.path, entry.metadata));
		}

		if (skillPaths.length > 0) {
			this.lastSkillPaths = this.mergePaths(
				this.lastSkillPaths,
				skillPaths.map((entry) => entry.path),
			);
			this.updateSkillsFromPaths(this.lastSkillPaths, this.resourceMetadataByPath);
		}
	}

	private classifyResourcePath(path: string): ResourceChangeKind | undefined {
		const normalizedPath = resolve(path);
		const under = (root: string): boolean => {
			const normalizedRoot = resolve(root);
			return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}${sep}`);
		};
		const resourceRoot = (resourcePath: string): string => {
			const resolved = this.resolveResourcePath(resourcePath);
			try {
				return existsSync(resolved) && statSync(resolved).isDirectory() ? resolved : dirname(resolved);
			} catch {
				return dirname(resolved);
			}
		};
		const roots = {
			extension: [
				join(this.cwd, CONFIG_DIR_NAME, "extensions"),
				join(this.agentDir, "extensions"),
				...this.extensionsResult.extensions.map((extension) => dirname(extension.resolvedPath)),
				...this.additionalExtensionPaths.map((path) => dirname(this.resolveResourcePath(path))),
			],
			skill: [
				join(this.cwd, CONFIG_DIR_NAME, "skills"),
				join(this.agentDir, "skills"),
				...this.additionalSkillPaths.map(resourceRoot),
				...this.lastSkillPaths.map(resourceRoot),
			],
		};

		if (
			normalizedPath === join(this.cwd, CONFIG_DIR_NAME, "settings.json") ||
			normalizedPath === join(this.agentDir, "settings.json")
		) {
			return "settings";
		}
		if (normalizedPath === join(this.agentDir, "keybindings.json")) return "keybindings";
		if (
			["package.json", "package-lock.json", "npm-shrinkwrap.json"].includes(basename(normalizedPath)) &&
			(under(join(this.cwd, CONFIG_DIR_NAME)) || under(this.agentDir))
		) {
			return "extension";
		}
		if (normalizedPath === join(this.agentDir, "models.json")) return "models";
		if (normalizedPath === join(this.agentDir, "auth.json")) return "auth";
		if (normalizedPath === join(this.agentDir, "trust.json")) return "trust";
		const systemPromptPaths = [
			join(this.cwd, CONFIG_DIR_NAME, "SYSTEM.md"),
			join(this.cwd, CONFIG_DIR_NAME, "APPEND_SYSTEM.md"),
			join(this.agentDir, "SYSTEM.md"),
			join(this.agentDir, "APPEND_SYSTEM.md"),
			this.systemPromptSource,
			...(this.appendSystemPromptSource ?? []),
		]
			.filter((promptPath): promptPath is string => Boolean(promptPath))
			.map((promptPath) => resolvePath(promptPath, this.cwd, { normalizeUnicodeSpaces: true }));
		if (systemPromptPaths.includes(normalizedPath)) {
			return "system-prompt";
		}
		for (const root of roots.extension) if (under(root)) return "extension";
		for (const root of roots.skill) if (under(root)) return "skill";
		return undefined;
	}

	watchResources(onChange: (changes: ResourceChange[]) => void): () => void {
		const directories = new Set<string>([
			this.cwd,
			join(this.cwd, CONFIG_DIR_NAME),
			this.agentDir,
			join(this.cwd, CONFIG_DIR_NAME, "extensions"),
			join(this.agentDir, "extensions"),
			join(this.cwd, CONFIG_DIR_NAME, "skills"),
			join(this.agentDir, "skills"),
		]);
		for (const extension of this.extensionsResult.extensions) {
			directories.add(dirname(extension.resolvedPath));
		}
		for (const extensionPath of this.additionalExtensionPaths) {
			const resolved = resolvePath(extensionPath, this.cwd, { normalizeUnicodeSpaces: true });
			directories.add(existsSync(resolved) && statSync(resolved).isDirectory() ? resolved : dirname(resolved));
		}
		for (const resourcePath of [...this.additionalSkillPaths, ...this.lastSkillPaths]) {
			const resolved = resolvePath(resourcePath, this.cwd, { normalizeUnicodeSpaces: true });
			directories.add(existsSync(resolved) && statSync(resolved).isDirectory() ? resolved : dirname(resolved));
		}
		for (const promptPath of [this.systemPromptSource, ...(this.appendSystemPromptSource ?? [])].filter(
			(path): path is string => Boolean(path),
		)) {
			const resolved = resolvePath(promptPath, this.cwd, { normalizeUnicodeSpaces: true });
			if (!existsSync(resolved)) continue;
			directories.add(dirname(resolved));
		}

		const watchers: FSWatcher[] = [];
		let timer: ReturnType<typeof setTimeout> | undefined;
		const pending = new Map<string, ResourceChange>();
		const reflectPersistencePath = join(this.cwd, CONFIG_DIR_NAME, "reflect.json");
		const modelsStorePath = join(this.agentDir, "models-store.json");
		const trustPersistencePath = join(this.agentDir, "trust.json");
		const projectConfigDir = join(this.cwd, CONFIG_DIR_NAME);
		const schedule = (directory: string, _eventType: string, filename: string | Buffer | null): void => {
			const changedPath = filename ? resolve(directory, filename.toString()) : resolve(directory);
			if (
				changedPath === reflectPersistencePath ||
				changedPath.startsWith(`${reflectPersistencePath}.`) ||
				changedPath === modelsStorePath ||
				changedPath.startsWith(`${modelsStorePath}.`) ||
				changedPath.startsWith(`${trustPersistencePath}.`) ||
				(changedPath.endsWith(".lock") &&
					(changedPath.startsWith(`${projectConfigDir}${sep}`) ||
						changedPath.startsWith(`${this.agentDir}${sep}`)))
			) {
				return;
			}
			const kind = this.classifyResourcePath(changedPath);
			if (!kind) return;
			pending.set(changedPath, { path: changedPath, kind });
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				timer = undefined;
				const changes = [...pending.values()];
				pending.clear();
				onChange(changes);
			}, 150);
		};
		for (const directory of directories) {
			const watcher = watchWithErrorHandler(
				directory,
				(eventType, filename) => schedule(directory, eventType, filename),
				() => {},
			);
			if (watcher) watchers.push(watcher);
		}
		return () => {
			if (timer) clearTimeout(timer);
			pending.clear();
			for (const watcher of watchers) closeWatcher(watcher);
		};
	}

	async loadProjectTrustExtensions(): Promise<LoadExtensionsResult> {
		// Force untrusted project settings for the bootstrap pass. This keeps project-local
		// extensions/packages out while still loading user/global and temporary CLI extensions.
		this.settingsManager.setProjectTrusted(false);
		await this.settingsManager.reload();
		return this.loadCurrentExtensionSet({ includeInlineFactories: true });
	}

	private captureState(): ResourceLoaderState {
		return {
			extensionsResult: this.extensionsResult,
			skills: this.skills,
			skillDiagnostics: this.skillDiagnostics,
			systemPrompt: this.systemPrompt,
			systemPromptSourcePath: this.systemPromptSourcePath,
			appendSystemPrompt: this.appendSystemPrompt,
			appendSystemPromptSourcePaths: this.appendSystemPromptSourcePaths,
			lastSkillPaths: this.lastSkillPaths,
			baseSkillPaths: this.baseSkillPaths,
			extensionSkillPaths: this.extensionSkillPaths,
			extensionSkillSourceInfos: this.extensionSkillSourceInfos,
			resourceMetadataByPath: this.resourceMetadataByPath,
			loaded: this.loaded,
		};
	}

	private restoreState(state: ResourceLoaderState): void {
		this.extensionsResult = state.extensionsResult;
		this.skills = state.skills;
		this.skillDiagnostics = state.skillDiagnostics;
		this.systemPrompt = state.systemPrompt;
		this.systemPromptSourcePath = state.systemPromptSourcePath;
		this.appendSystemPrompt = state.appendSystemPrompt;
		this.appendSystemPromptSourcePaths = state.appendSystemPromptSourcePaths;
		this.lastSkillPaths = state.lastSkillPaths;
		this.baseSkillPaths = state.baseSkillPaths;
		this.extensionSkillPaths = state.extensionSkillPaths;
		this.extensionSkillSourceInfos = state.extensionSkillSourceInfos;
		this.resourceMetadataByPath = state.resourceMetadataByPath;
		this.loaded = state.loaded;
	}

	private createCandidate(): DefaultResourceLoader {
		return new DefaultResourceLoader({
			cwd: this.cwd,
			agentDir: this.agentDir,
			settingsManager: this.settingsManager,
			eventBus: this.eventBus,
			additionalExtensionPaths: [...this.additionalExtensionPaths],
			additionalSkillPaths: [...this.additionalSkillPaths],
			extensionFactories: [...this.extensionFactories],
			noExtensions: this.noExtensions,
			noSkills: this.noSkills,
			systemPrompt: this.systemPromptSource,
			appendSystemPrompt: this.appendSystemPromptSource,
			extensionsOverride: this.extensionsOverride,
			skillsOverride: this.skillsOverride,
			systemPromptOverride: this.systemPromptOverride,
			appendSystemPromptOverride: this.appendSystemPromptOverride,
		});
	}

	private clearState(): void {
		this.extensionsResult = { extensions: [], errors: [], runtime: createExtensionRuntime() };
		this.skills = [];
		this.skillDiagnostics = [];
		this.systemPrompt = undefined;
		this.systemPromptSourcePath = undefined;
		this.appendSystemPrompt = [];
		this.appendSystemPromptSourcePaths = [];
		this.lastSkillPaths = [];
		this.baseSkillPaths = [];
		this.extensionSkillPaths = new Set();
		this.extensionSkillSourceInfos = new Map();
		this.resourceMetadataByPath = new Map();
		this.loaded = false;
	}

	private async disposeStateExtensions(state: ResourceLoaderState): Promise<void> {
		await this.disposeExtensions(state.extensionsResult.extensions);
	}

	private async disposeExtensions(extensions: Extension[]): Promise<void> {
		await Promise.all(extensions.map((extension) => extension.dispose?.()));
	}

	private resetExtensionResources(): void {
		this.extensionSkillPaths = new Set();
		this.extensionSkillSourceInfos = new Map();
		this.lastSkillPaths = [...this.baseSkillPaths];
		this.updateSkillsFromPaths(this.lastSkillPaths, this.resourceMetadataByPath);
	}

	private async reloadConfiguredResources(kinds: ReadonlySet<ResourceChangeKind>): Promise<void> {
		const resolvedPaths = await this.packageManager.resolve();
		const cliPaths = await this.packageManager.resolveExtensionSources(this.additionalExtensionPaths, {
			temporary: true,
		});
		const metadataByPath = new Map(this.resourceMetadataByPath);
		const enabled = (resources: ResolvedResource[]): ResolvedResource[] => {
			for (const resource of resources) metadataByPath.set(resource.path, resource.metadata);
			return resources.filter((resource) => resource.enabled);
		};

		if (kinds.has("skill")) {
			const configured = enabled(resolvedPaths.skills).map((resource) =>
				this.mapSkillPath(resource, metadataByPath),
			);
			const temporary = enabled(cliPaths.skills).map((resource) => resource.path);
			this.baseSkillPaths = this.noSkills
				? this.mergePaths(temporary, this.additionalSkillPaths)
				: this.mergePaths([...temporary, ...configured], this.additionalSkillPaths);
			this.lastSkillPaths = this.mergePaths(this.baseSkillPaths, [...this.extensionSkillPaths]);
			this.updateSkillsFromPaths(this.lastSkillPaths, metadataByPath);
		}
		this.resourceMetadataByPath = metadataByPath;
	}

	private async prepareLoadedState(options?: ResourceLoaderReloadOptions): Promise<{
		candidate: DefaultResourceLoader;
		state: ResourceLoaderState;
	}> {
		const candidate = this.createCandidate();
		try {
			await candidate.loadState(options);
			return { candidate, state: candidate.captureState() };
		} catch (error) {
			await candidate.disposeStateExtensions(candidate.captureState());
			throw error;
		}
	}

	async prepareLoad(options?: ResourceLoaderReloadOptions): Promise<ResourceLoadTransaction> {
		const previousState = this.captureState();
		const previousSettings = this.settingsManager.captureState();
		let candidate: DefaultResourceLoader;
		let nextState: ResourceLoaderState;
		let nextSettings: ReturnType<SettingsManager["captureState"]>;
		try {
			if (options?.projectTrusted !== undefined) {
				this.settingsManager.setProjectTrusted(options.projectTrusted);
			}
			({ candidate, state: nextState } = await this.prepareLoadedState(options));
			nextSettings = this.settingsManager.captureState();
			this.settingsManager.restoreState(previousSettings);
		} catch (error) {
			this.settingsManager.restoreState(previousSettings);
			throw error;
		}
		const transaction = new AtomicTransaction();
		transaction.stage(
			() => {
				this.settingsManager.restoreState(nextSettings);
				this.restoreState(nextState);
			},
			async () => {
				this.settingsManager.restoreState(previousSettings);
				this.restoreState(previousState);
				await candidate.disposeStateExtensions(nextState);
			},
		);
		return transaction;
	}

	async load(options?: ResourceLoaderReloadOptions): Promise<void> {
		await executeAtomic(await this.prepareLoad(options));
	}

	private async resolveExtensionPaths(): Promise<{
		paths: string[];
		metadataByPath: Map<string, PathMetadata>;
	}> {
		const resolvedPaths = await this.packageManager.resolve();
		const cliExtensionPaths = await this.packageManager.resolveExtensionSources(this.additionalExtensionPaths, {
			temporary: true,
		});
		const metadataByPath = new Map(this.resourceMetadataByPath);
		const enabledPaths = (resources: ResolvedResource[]): string[] => {
			for (const resource of resources) metadataByPath.set(resource.path, resource.metadata);
			return resources.filter((resource) => resource.enabled).map((resource) => resource.path);
		};
		for (const resource of cliExtensionPaths.extensions) {
			metadataByPath.set(resource.path, resource.metadata);
		}
		const enabledExtensions = enabledPaths(resolvedPaths.extensions);
		const cliEnabledExtensions = enabledPaths(cliExtensionPaths.extensions);
		return {
			paths: this.noExtensions ? cliEnabledExtensions : this.mergePaths(cliEnabledExtensions, enabledExtensions),
			metadataByPath,
		};
	}

	private async extensionPathsChanged(
		previousSettings: ReturnType<SettingsManager["captureState"]>,
		nextSettings: ReturnType<SettingsManager["captureState"]>,
	): Promise<boolean> {
		const currentSettings = this.settingsManager.captureState();
		try {
			this.settingsManager.restoreState(previousSettings);
			const previousPaths = (await this.resolveExtensionPaths()).paths;
			this.settingsManager.restoreState(nextSettings);
			const nextPaths = (await this.resolveExtensionPaths()).paths;
			return !isDeepStrictEqual(previousPaths, nextPaths);
		} finally {
			this.settingsManager.restoreState(currentSettings);
		}
	}

	private async prepareExtensionGraphReload(
		previousSettings: ReturnType<SettingsManager["captureState"]>,
		nextSettings: ReturnType<SettingsManager["captureState"]>,
		resourceKinds: readonly ResourceChangeKind[],
	): Promise<ResourceLoadTransaction> {
		let resources: ResourceLoadTransaction | undefined;
		let extensions: ResourceLoadTransaction;
		this.settingsManager.restoreState(nextSettings);
		try {
			resources = await this.prepareResourceReload(resourceKinds);
			extensions = await this.prepareExtensionsReload();
		} catch (error) {
			await resources?.rollback();
			throw error;
		} finally {
			this.settingsManager.restoreState(previousSettings);
		}
		const transaction = new AtomicTransaction();
		transaction.stage(
			() => this.settingsManager.restoreState(nextSettings),
			() => this.settingsManager.restoreState(previousSettings),
		);
		transaction.stageOperation(resources);
		transaction.stageOperation(extensions);
		return Object.assign(transaction, {
			reloadMode: "extensions" as const,
			changedSettings: changedSettings(previousSettings.settings, nextSettings.settings),
		});
	}

	private async loadExtensionState(): Promise<{
		result: LoadExtensionsResult;
		metadataByPath: Map<string, PathMetadata>;
	}> {
		const { paths, metadataByPath } = await this.resolveExtensionPaths();
		const result = await this.loadFinalExtensionSet(paths, undefined);
		for (const extensionPath of this.additionalExtensionPaths) {
			if (isLocalPath(extensionPath)) {
				const resolved = this.resolveResourcePath(extensionPath);
				if (!existsSync(resolved)) {
					result.errors.push({ path: resolved, error: `Extension path does not exist: ${resolved}` });
				}
			}
		}
		const extensionsResult = this.extensionsOverride ? this.extensionsOverride(result) : result;
		this.applyExtensionSourceInfo(extensionsResult.extensions, metadataByPath);
		return { result: extensionsResult, metadataByPath };
	}

	async prepareExtensionsReload(kinds: readonly ResourceChangeKind[] = []): Promise<ResourceLoadTransaction> {
		const resourceKinds = kinds.filter((kind) => kind !== "extension");
		if (resourceKinds.length > 0) {
			const resources = await this.prepareResourceReload(resourceKinds);
			if (resources.reloadMode === "extensions") return resources;
			let extensions: ResourceLoadTransaction;
			try {
				extensions = await this.prepareExtensionsReload();
			} catch (error) {
				await resources.rollback();
				throw error;
			}
			const transaction = new AtomicTransaction();
			transaction.stageOperation(resources);
			transaction.stageOperation(extensions);
			return Object.assign(transaction, {
				reloadMode: "extensions" as const,
				changedSettings: resources.changedSettings,
			});
		}
		const previousState = this.captureState();
		const previousResult = previousState.extensionsResult;
		const { result: nextResult, metadataByPath } = await this.loadExtensionState();
		if (nextResult.errors.length > 0) {
			await this.disposeExtensions(nextResult.extensions);
			throw new AggregateError(
				nextResult.errors.map(({ path, error }) => new Error(`${path}: ${error}`)),
				"Extension reload failed",
			);
		}
		for (const [name, value] of previousResult.runtime.flagValues) {
			nextResult.runtime.flagValues.set(name, value);
		}
		const transaction = new AtomicTransaction();
		transaction.stage(
			() => {
				this.extensionsResult = nextResult;
				this.resourceMetadataByPath = metadataByPath;
				this.resetExtensionResources();
			},
			async () => {
				this.restoreState(previousState);
				if (nextResult !== previousResult) await this.disposeExtensions(nextResult.extensions);
			},
			async () => {
				if (nextResult !== previousResult) await this.disposeExtensions(previousResult.extensions);
			},
		);
		return transaction;
	}

	async prepareProjectTrustReload(
		trusted: boolean,
		kinds: readonly ResourceChangeKind[] = [],
	): Promise<ResourceLoadTransaction> {
		const previousSettings = this.settingsManager.captureState();
		if (previousSettings.projectTrusted === trusted) {
			const remainingKinds = kinds.filter((kind) => kind !== "trust");
			if (remainingKinds.length === 0) return new AtomicTransaction();
			return remainingKinds.includes("extension")
				? this.prepareExtensionsReload(remainingKinds)
				: this.prepareResourceReload(remainingKinds);
		}
		let nextSettings: ReturnType<SettingsManager["captureState"]>;
		try {
			this.settingsManager.setProjectTrusted(trusted);
			await this.settingsManager.reload();
			nextSettings = this.settingsManager.captureState();
		} finally {
			this.settingsManager.restoreState(previousSettings);
		}
		const resourceKinds = [
			...new Set<ResourceChangeKind>([
				"skill",
				"system-prompt",
				"settings",
				...kinds.filter((kind) => kind !== "trust" && kind !== "extension"),
			]),
		];
		if (kinds.includes("extension") || (await this.extensionPathsChanged(previousSettings, nextSettings))) {
			return this.prepareExtensionGraphReload(previousSettings, nextSettings, resourceKinds);
		}

		let resources: ResourceLoadTransaction;
		this.settingsManager.restoreState(nextSettings);
		try {
			resources = await this.prepareResourceReload(resourceKinds);
		} finally {
			this.settingsManager.restoreState(previousSettings);
		}
		const transaction = new AtomicTransaction();
		transaction.stage(
			() => this.settingsManager.restoreState(nextSettings),
			() => this.settingsManager.restoreState(previousSettings),
		);
		transaction.stageOperation(resources);
		return Object.assign(transaction, {
			reloadMode: "partial" as const,
			changedSettings: changedSettings(previousSettings.settings, nextSettings.settings),
		});
	}

	async prepareSkillReplace(name: string, content: string): Promise<ResourceLoadTransaction> {
		const previousState = this.captureState();
		const index = previousState.skills.findIndex((skill) => skill.name === name);
		const current = previousState.skills[index];
		if (!current) throw new Error(`Skill not found: ${name}`);
		const parsed = parseSkillContent(current.filePath, content, current.sourceInfo.source);
		if (!parsed.skill || parsed.diagnostics.length > 0) {
			throw new AggregateError(
				parsed.diagnostics.map((diagnostic) => new Error(diagnostic.message)),
				`Invalid skill replacement: ${name}`,
			);
		}
		if (previousState.skills.some((skill, skillIndex) => skillIndex !== index && skill.name === parsed.skill?.name)) {
			throw new Error(`Skill name already exists: ${parsed.skill.name}`);
		}
		const replacement: Skill = {
			...parsed.skill,
			filePath: current.filePath,
			baseDir: current.baseDir,
			sourceInfo: current.sourceInfo,
		};
		const nextState: ResourceLoaderState = {
			...previousState,
			skills: previousState.skills.map((skill, skillIndex) => (skillIndex === index ? replacement : skill)),
		};
		const transaction = new AtomicTransaction();
		transaction.stage(
			() => this.restoreState(nextState),
			() => this.restoreState(previousState),
		);
		return Object.assign(transaction, { reloadMode: "partial" as const });
	}

	async prepareResourceReload(kinds: readonly ResourceChangeKind[]): Promise<ResourceLoadTransaction> {
		const supported = new Set<ResourceChangeKind>([
			"skill",
			"system-prompt",
			"keybindings",
			"settings",
			"models",
			"auth",
		]);
		if (!this.loaded) throw new Error("Cannot reload resources before the loader is loaded");
		if (kinds.length === 0) return new AtomicTransaction();
		const unsupported = kinds.find((kind) => !supported.has(kind));
		if (unsupported) throw new Error(`Resource kind requires its dedicated transaction: ${unsupported}`);

		const previousState = this.captureState();
		const previousSettings = this.settingsManager.captureState();
		const effectiveKinds = new Set(kinds);
		let nextSettings: ReturnType<SettingsManager["captureState"]> | undefined;
		let changedSettingKeys: (keyof Settings)[] | undefined;
		if (kinds.includes("settings")) {
			try {
				await this.settingsManager.reload();
				nextSettings = this.settingsManager.captureState();
				this.settingsManager.restoreState(previousSettings);
			} catch (error) {
				this.settingsManager.restoreState(previousSettings);
				throw error;
			}
			changedSettingKeys = changedSettings(previousSettings.settings, nextSettings.settings);
			if (
				settingsRequireExtensionReload(previousSettings.settings, nextSettings.settings) &&
				(await this.extensionPathsChanged(previousSettings, nextSettings))
			) {
				return this.prepareExtensionGraphReload(previousSettings, nextSettings, ["skill", "settings"]);
			}
			if (changedSettingKeys.includes("packages")) {
				effectiveKinds.add("skill");
			}
			if (changedSettingKeys.includes("skills")) effectiveKinds.add("skill");
		}
		const candidate = this.createCandidate();
		candidate.restoreState(previousState);
		if (effectiveKinds.has("skill")) {
			if (nextSettings) this.settingsManager.restoreState(nextSettings);
			try {
				await candidate.reloadConfiguredResources(effectiveKinds);
			} finally {
				if (nextSettings) this.settingsManager.restoreState(previousSettings);
			}
		}
		for (const kind of effectiveKinds) {
			switch (kind) {
				case "skill":
					break;
				case "system-prompt":
					candidate.updateSystemPrompt();
					break;
				case "keybindings":
				case "settings":
				case "models":
				case "auth":
					break;
			}
		}
		const failures = (effectiveKinds.has("skill") ? candidate.skillDiagnostics : []).filter(
			(diagnostic) => diagnostic.type !== "collision",
		);
		if (failures.length > 0) {
			throw new AggregateError(
				failures.map(
					(diagnostic) => new Error(`${diagnostic.path ? `${diagnostic.path}: ` : ""}${diagnostic.message}`),
				),
				"Resource reload failed",
			);
		}
		const nextState = candidate.captureState();
		const transaction = new AtomicTransaction();
		transaction.stage(
			() => {
				if (nextSettings) this.settingsManager.restoreState(nextSettings);
				this.restoreState(nextState);
			},
			() => {
				this.settingsManager.restoreState(previousSettings);
				this.restoreState(previousState);
			},
		);
		return Object.assign(transaction, {
			reloadMode: "partial",
			changedSettings: changedSettingKeys,
		} satisfies Pick<ResourceLoadTransaction, "reloadMode" | "changedSettings">);
	}

	async prepareUnload(): Promise<ResourceLoadTransaction> {
		const previousState = this.captureState();
		const transaction = new AtomicTransaction();
		transaction.stage(
			() => {
				this.clearState();
			},
			() => {
				this.restoreState(previousState);
			},
			() => this.disposeStateExtensions(previousState),
		);
		return transaction;
	}

	async unload(): Promise<void> {
		await executeAtomic(await this.prepareUnload());
	}

	async prepareReload(options?: ResourceLoaderReloadOptions): Promise<ResourceLoadTransaction> {
		const previousState = this.captureState();
		const previousSettings = this.settingsManager.captureState();
		let candidate: DefaultResourceLoader;
		let nextState: ResourceLoaderState;
		let nextSettings: ReturnType<SettingsManager["captureState"]>;
		try {
			if (options?.projectTrusted !== undefined) {
				this.settingsManager.setProjectTrusted(options.projectTrusted);
			}
			({ candidate, state: nextState } = await this.prepareLoadedState(options));
			if (previousState.loaded && nextState.extensionsResult.errors.length > 0) {
				await candidate.disposeStateExtensions(nextState);
				throw new AggregateError(
					nextState.extensionsResult.errors.map(({ path, error }) => new Error(`${path}: ${error}`)),
					"Resource reload failed",
				);
			}
			nextSettings = this.settingsManager.captureState();
			this.settingsManager.restoreState(previousSettings);
		} catch (error) {
			this.settingsManager.restoreState(previousSettings);
			throw error;
		}
		const transaction = new AtomicTransaction();
		transaction.stage(
			() => {
				this.settingsManager.restoreState(nextSettings);
				this.restoreState(nextState);
			},
			async () => {
				this.settingsManager.restoreState(previousSettings);
				this.restoreState(previousState);
				await candidate.disposeStateExtensions(nextState);
			},
			() => this.disposeStateExtensions(previousState),
		);
		return Object.assign(transaction, {
			changedSettings: changedSettings(previousSettings.settings, nextSettings.settings),
		} satisfies Pick<ResourceLoadTransaction, "changedSettings">);
	}

	async reload(options?: ResourceLoaderReloadOptions): Promise<void> {
		await executeAtomic(await this.prepareReload(options));
	}

	private async loadState(options?: ResourceLoaderReloadOptions): Promise<void> {
		resetTimings("extensions");

		let preTrustExtensions: LoadExtensionsResult | undefined;
		if (options?.resolveProjectTrust) {
			preTrustExtensions = await this.loadProjectTrustExtensions();
			const projectTrusted = await options.resolveProjectTrust({ extensionsResult: preTrustExtensions });
			this.settingsManager.setProjectTrusted(projectTrusted);
		}

		// reload() preserves SettingsManager.projectTrusted and reloads settings for that trust state.
		await this.settingsManager.reload();
		const resolvedPaths = await this.packageManager.resolve();
		const cliExtensionPaths = await this.packageManager.resolveExtensionSources(this.additionalExtensionPaths, {
			temporary: true,
		});
		// Kept on the instance so post-reload passes (extendResources) can still resolve package metadata.
		this.resourceMetadataByPath = new Map();
		const metadataByPath = this.resourceMetadataByPath;

		this.extensionSkillSourceInfos = new Map();

		// Helper to extract enabled paths and store metadata
		const getEnabledResources = (resources: ResolvedResource[]): ResolvedResource[] => {
			for (const r of resources) {
				if (!metadataByPath.has(r.path)) {
					metadataByPath.set(r.path, r.metadata);
				}
			}
			return resources.filter((r) => r.enabled);
		};

		const getEnabledPaths = (resources: ResolvedResource[]): string[] =>
			getEnabledResources(resources).map((r) => r.path);
		const enabledExtensions = getEnabledPaths(resolvedPaths.extensions);
		const enabledSkillResources = getEnabledResources(resolvedPaths.skills);

		const enabledSkills = enabledSkillResources.map((resource) => this.mapSkillPath(resource, metadataByPath));

		// Add CLI paths metadata
		for (const r of cliExtensionPaths.extensions) {
			if (!metadataByPath.has(r.path)) {
				metadataByPath.set(r.path, { source: "cli", scope: "temporary", origin: "top-level" });
			}
		}
		for (const r of cliExtensionPaths.skills) {
			if (!metadataByPath.has(r.path)) {
				metadataByPath.set(r.path, { source: "cli", scope: "temporary", origin: "top-level" });
			}
		}

		const cliEnabledExtensions = getEnabledPaths(cliExtensionPaths.extensions);
		const cliEnabledSkills = getEnabledPaths(cliExtensionPaths.skills);

		const extensionPaths = this.noExtensions
			? cliEnabledExtensions
			: this.mergePaths(cliEnabledExtensions, enabledExtensions);

		const extensionsResult = await this.loadFinalExtensionSet(extensionPaths, preTrustExtensions);
		for (const p of this.additionalExtensionPaths) {
			if (isLocalPath(p)) {
				const resolved = this.resolveResourcePath(p);
				if (!existsSync(resolved)) {
					extensionsResult.errors.push({ path: resolved, error: `Extension path does not exist: ${resolved}` });
				}
			}
		}
		this.extensionsResult = this.extensionsOverride ? this.extensionsOverride(extensionsResult) : extensionsResult;
		this.applyExtensionSourceInfo(this.extensionsResult.extensions, metadataByPath);

		const skillPaths = this.noSkills
			? this.mergePaths(cliEnabledSkills, this.additionalSkillPaths)
			: this.mergePaths([...cliEnabledSkills, ...enabledSkills], this.additionalSkillPaths);

		this.lastSkillPaths = skillPaths;
		this.baseSkillPaths = [...skillPaths];
		this.extensionSkillPaths = new Set();
		this.updateSkillsFromPaths(skillPaths, metadataByPath);
		for (const p of this.additionalSkillPaths) {
			if (isLocalPath(p)) {
				const resolved = this.resolveResourcePath(p);
				if (!existsSync(resolved) && !this.skillDiagnostics.some((d) => d.path === resolved)) {
					this.skillDiagnostics.push({ type: "error", message: "Skill path does not exist", path: resolved });
				}
			}
		}

		this.updateSystemPrompt();
		this.loaded = true;
	}

	private async loadCurrentExtensionSet(options: { includeInlineFactories: boolean }): Promise<LoadExtensionsResult> {
		const resolvedPaths = await this.packageManager.resolve();
		const cliExtensionPaths = await this.packageManager.resolveExtensionSources(this.additionalExtensionPaths, {
			temporary: true,
		});
		const enabledExtensions = resolvedPaths.extensions.filter((r) => r.enabled).map((r) => r.path);
		const cliEnabledExtensions = cliExtensionPaths.extensions.filter((r) => r.enabled).map((r) => r.path);
		const extensionPaths = this.noExtensions
			? cliEnabledExtensions
			: this.mergePaths(cliEnabledExtensions, enabledExtensions);
		const extensionsResult = await loadExtensionsCached(extensionPaths, this.cwd, this.eventBus);
		if (!options.includeInlineFactories) {
			return extensionsResult;
		}

		const inlineExtensions = await this.loadExtensionFactories(extensionsResult.runtime);
		extensionsResult.extensions.push(...inlineExtensions.extensions);
		extensionsResult.errors.push(...inlineExtensions.errors);
		return extensionsResult;
	}

	private resolveExtensionLoadPath(path: string): string {
		return resolvePath(path, this.cwd, { normalizeUnicodeSpaces: true });
	}

	private async loadFinalExtensionSet(
		extensionPaths: string[],
		preTrustExtensions: LoadExtensionsResult | undefined,
	): Promise<LoadExtensionsResult> {
		if (!preTrustExtensions) {
			const extensionsResult = await loadExtensionsCached(extensionPaths, this.cwd, this.eventBus);
			const inlineExtensions = await this.loadExtensionFactories(extensionsResult.runtime);
			extensionsResult.extensions.push(...inlineExtensions.extensions);
			extensionsResult.errors.push(...inlineExtensions.errors);
			this.addExtensionConflictDiagnostics(extensionsResult);
			return extensionsResult;
		}

		const preloadedByPath = new Map(
			preTrustExtensions.extensions
				.filter((extension) => !extension.path.startsWith("<inline:"))
				.map((extension) => [extension.resolvedPath, extension]),
		);
		const failedPreloadPaths = new Set(
			preTrustExtensions.errors.map((error) => this.resolveExtensionLoadPath(error.path)),
		);
		const remainingPaths = extensionPaths.filter((path) => {
			const resolvedPath = this.resolveExtensionLoadPath(path);
			return !preloadedByPath.has(resolvedPath) && !failedPreloadPaths.has(resolvedPath);
		});
		const remainingExtensions = await loadExtensionsCached(
			remainingPaths,
			this.cwd,
			this.eventBus,
			preTrustExtensions.runtime,
		);
		const loadedByPath = new Map(preloadedByPath);
		for (const extension of remainingExtensions.extensions) {
			loadedByPath.set(extension.resolvedPath, extension);
		}

		const factoryPaths = new Set(
			this.extensionFactories.flatMap((input, index) => {
				if (typeof input === "function") return [`<inline:${index + 1}>`];
				return "path" in input ? [this.resolveExtensionLoadPath(input.path)] : [`<inline:${input.name}>`];
			}),
		);
		const factoryExtensions = preTrustExtensions.extensions.filter(
			(extension) => factoryPaths.has(extension.path) || factoryPaths.has(extension.resolvedPath),
		);
		const orderedExtensions = extensionPaths
			.map((path) => loadedByPath.get(this.resolveExtensionLoadPath(path)))
			.filter((extension): extension is Extension => extension !== undefined);
		orderedExtensions.push(...factoryExtensions);

		const extensionsResult: LoadExtensionsResult = {
			extensions: orderedExtensions,
			errors: [...preTrustExtensions.errors, ...remainingExtensions.errors],
			runtime: preTrustExtensions.runtime,
		};
		this.addExtensionConflictDiagnostics(extensionsResult);
		return extensionsResult;
	}

	private addExtensionConflictDiagnostics(extensionsResult: LoadExtensionsResult): void {
		// Detect extension conflicts (tools, commands, flags with same names from different extensions)
		// Keep all extensions loaded. Conflicts are reported as diagnostics, and precedence is handled by load order.
		const conflicts = this.detectExtensionConflicts(extensionsResult.extensions);
		for (const conflict of conflicts) {
			extensionsResult.errors.push({ path: conflict.path, error: conflict.message });
		}
	}

	private mapSkillPath(resource: ResolvedResource, metadataByPath: Map<string, PathMetadata>): string {
		if (resource.metadata.source !== "auto" && resource.metadata.origin !== "package") {
			return resource.path;
		}
		try {
			const stats = statSync(resource.path);
			if (!stats.isDirectory()) {
				return resource.path;
			}
		} catch {
			return resource.path;
		}
		const skillFile = join(resource.path, "SKILL.md");
		if (existsSync(skillFile)) {
			if (!metadataByPath.has(skillFile)) {
				metadataByPath.set(skillFile, resource.metadata);
			}
			return skillFile;
		}
		return resource.path;
	}

	private normalizeExtensionPaths(
		entries: Array<{ path: string; metadata: PathMetadata }>,
	): Array<{ path: string; metadata: PathMetadata }> {
		return entries.map((entry) => {
			const metadata = entry.metadata.baseDir
				? { ...entry.metadata, baseDir: this.resolveResourcePath(entry.metadata.baseDir) }
				: entry.metadata;
			return {
				path: this.resolveResourcePath(entry.path),
				metadata,
			};
		});
	}

	private updateSkillsFromPaths(skillPaths: string[], metadataByPath?: Map<string, PathMetadata>): void {
		let skillsResult: { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
		if (this.noSkills && skillPaths.length === 0) {
			skillsResult = { skills: [], diagnostics: [] };
		} else {
			skillsResult = loadSkills({
				cwd: this.cwd,
				agentDir: this.agentDir,
				skillPaths,
				includeDefaults: false,
			});
		}
		const resolvedSkills = this.skillsOverride ? this.skillsOverride(skillsResult) : skillsResult;
		this.skills = resolvedSkills.skills.map((skill) => ({
			...skill,
			sourceInfo:
				this.findSourceInfoForPath(skill.filePath, this.extensionSkillSourceInfos, metadataByPath) ??
				skill.sourceInfo ??
				this.getDefaultSourceInfoForPath(skill.filePath),
		}));
		this.skillDiagnostics = resolvedSkills.diagnostics;
	}

	private updateSystemPrompt(): void {
		const systemPromptSource = this.systemPromptSource ?? this.discoverSystemPromptFile();
		const baseSystemPrompt = resolvePromptInput(systemPromptSource, "system prompt");
		this.systemPrompt = this.systemPromptOverride ? this.systemPromptOverride(baseSystemPrompt) : baseSystemPrompt;
		this.systemPromptSourcePath =
			systemPromptSource && existsSync(systemPromptSource) ? resolvePath(systemPromptSource) : undefined;

		let appendSources = this.appendSystemPromptSource;
		if (!appendSources) {
			const discoveredAppendSystemPromptFile = this.discoverAppendSystemPromptFile();
			appendSources = discoveredAppendSystemPromptFile ? [discoveredAppendSystemPromptFile] : [];
		}
		const baseAppend = appendSources
			.map((source) => resolvePromptInput(source, "append system prompt"))
			.filter((source): source is string => source !== undefined);
		this.appendSystemPrompt = this.appendSystemPromptOverride
			? this.appendSystemPromptOverride(baseAppend)
			: baseAppend;
		this.appendSystemPromptSourcePaths = appendSources
			.filter((source) => existsSync(source))
			.map((source) => resolvePath(source));
	}

	private applyExtensionSourceInfo(extensions: Extension[], metadataByPath: Map<string, PathMetadata>): void {
		for (const extension of extensions) {
			extension.sourceInfo =
				this.findSourceInfoForPath(extension.path, undefined, metadataByPath) ??
				this.getDefaultSourceInfoForPath(extension.path);
			for (const command of extension.commands.values()) {
				command.sourceInfo = extension.sourceInfo;
			}
			for (const tool of extension.tools.values()) {
				tool.sourceInfo = extension.sourceInfo;
			}
		}
	}

	private findSourceInfoForPath(
		resourcePath: string,
		extraSourceInfos?: Map<string, SourceInfo>,
		metadataByPath?: Map<string, PathMetadata>,
	): SourceInfo | undefined {
		if (!resourcePath) {
			return undefined;
		}

		if (resourcePath.startsWith("<")) {
			return this.getDefaultSourceInfoForPath(resourcePath);
		}

		const normalizedResourcePath = resolve(resourcePath);
		if (extraSourceInfos) {
			for (const [sourcePath, sourceInfo] of extraSourceInfos.entries()) {
				const normalizedSourcePath = resolve(sourcePath);
				if (
					normalizedResourcePath === normalizedSourcePath ||
					normalizedResourcePath.startsWith(`${normalizedSourcePath}${sep}`)
				) {
					return { ...sourceInfo, path: resourcePath };
				}
			}
		}

		if (metadataByPath) {
			const exact = metadataByPath.get(normalizedResourcePath) ?? metadataByPath.get(resourcePath);
			if (exact) {
				return createSourceInfo(resourcePath, exact);
			}

			for (const [sourcePath, metadata] of metadataByPath.entries()) {
				const normalizedSourcePath = resolve(sourcePath);
				if (
					normalizedResourcePath === normalizedSourcePath ||
					normalizedResourcePath.startsWith(`${normalizedSourcePath}${sep}`)
				) {
					return createSourceInfo(resourcePath, metadata);
				}
			}
		}

		return undefined;
	}

	private getDefaultSourceInfoForPath(filePath: string): SourceInfo {
		if (filePath.startsWith("<") && filePath.endsWith(">")) {
			return {
				path: filePath,
				source: filePath.slice(1, -1).split(":")[0] || "temporary",
				scope: "temporary",
				origin: "top-level",
			};
		}

		const normalizedPath = resolve(filePath);
		const agentRoots = [join(this.agentDir, "skills"), join(this.agentDir, "extensions")];
		const projectRoots = [join(this.cwd, CONFIG_DIR_NAME, "skills"), join(this.cwd, CONFIG_DIR_NAME, "extensions")];

		for (const root of agentRoots) {
			if (this.isUnderPath(normalizedPath, root)) {
				return { path: filePath, source: "local", scope: "user", origin: "top-level", baseDir: root };
			}
		}

		for (const root of projectRoots) {
			if (this.isUnderPath(normalizedPath, root)) {
				return { path: filePath, source: "local", scope: "project", origin: "top-level", baseDir: root };
			}
		}

		return {
			path: filePath,
			source: "local",
			scope: "temporary",
			origin: "top-level",
			baseDir: statSync(normalizedPath).isDirectory() ? normalizedPath : resolve(normalizedPath, ".."),
		};
	}

	private mergePaths(primary: string[], additional: string[]): string[] {
		const merged: string[] = [];
		const seen = new Set<string>();

		for (const p of [...primary, ...additional]) {
			const resolved = this.resolveResourcePath(p);
			const canonicalPath = canonicalizePath(resolved);
			if (seen.has(canonicalPath)) continue;
			seen.add(canonicalPath);
			merged.push(resolved);
		}

		return merged;
	}

	private resolveResourcePath(p: string): string {
		return resolvePath(p, this.cwd, { trim: true });
	}

	private async loadExtensionFactories(runtime: ExtensionRuntime): Promise<{
		extensions: Extension[];
		errors: Array<{ path: string; error: string }>;
	}> {
		const extensions: Extension[] = [];
		const errors: Array<{ path: string; error: string }> = [];

		for (const [index, input] of this.extensionFactories.entries()) {
			const isNamed = typeof input !== "function";
			if (isNamed && "path" in input) {
				try {
					const result = await loadExtensionsCached([input.path], this.cwd, this.eventBus, runtime);
					for (const error of result.errors) errors.push(error);
					const extension = result.extensions[0];
					if (extension) {
						extension.hidden = input.hidden;
						extensions.push(extension);
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : "failed to load extension";
					errors.push({ path: input.path, error: message });
				}
				continue;
			}
			const factory = isNamed ? input.factory : input;
			const extensionPath = `<inline:${isNamed ? input.name : index + 1}>`;
			try {
				const extension = await loadExtensionFromFactory(factory, this.cwd, this.eventBus, runtime, extensionPath);
				extension.hidden = isNamed && input.hidden;
				extensions.push(extension);
			} catch (error) {
				const message = error instanceof Error ? error.message : "failed to load extension";
				errors.push({ path: extensionPath, error: message });
			}
		}

		return { extensions, errors };
	}

	private discoverSystemPromptFile(): string | undefined {
		const projectPath = join(this.cwd, CONFIG_DIR_NAME, "SYSTEM.md");
		if (this.settingsManager.isProjectTrusted() && existsSync(projectPath)) {
			return projectPath;
		}

		const globalPath = join(this.agentDir, "SYSTEM.md");
		if (existsSync(globalPath)) {
			return globalPath;
		}

		return undefined;
	}

	private discoverAppendSystemPromptFile(): string | undefined {
		const projectPath = join(this.cwd, CONFIG_DIR_NAME, "APPEND_SYSTEM.md");
		if (this.settingsManager.isProjectTrusted() && existsSync(projectPath)) {
			return projectPath;
		}

		const globalPath = join(this.agentDir, "APPEND_SYSTEM.md");
		if (existsSync(globalPath)) {
			return globalPath;
		}

		return undefined;
	}

	private isUnderPath(target: string, root: string): boolean {
		const normalizedRoot = resolve(root);
		if (target === normalizedRoot) {
			return true;
		}
		const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
		return target.startsWith(prefix);
	}

	private detectExtensionConflicts(extensions: Extension[]): Array<{ path: string; message: string }> {
		const conflicts: Array<{ path: string; message: string }> = [];

		// Track which extension registered each tool and flag
		const toolOwners = new Map<string, string>();
		const flagOwners = new Map<string, string>();

		for (const ext of extensions) {
			// Check tools
			for (const toolName of ext.tools.keys()) {
				const existingOwner = toolOwners.get(toolName);
				if (existingOwner && existingOwner !== ext.path) {
					conflicts.push({
						path: ext.path,
						message: `Tool "${toolName}" conflicts with ${existingOwner}`,
					});
				} else {
					toolOwners.set(toolName, ext.path);
				}
			}

			// Check flags
			for (const flagName of ext.flags.keys()) {
				const existingOwner = flagOwners.get(flagName);
				if (existingOwner && existingOwner !== ext.path) {
					conflicts.push({
						path: ext.path,
						message: `Flag "--${flagName}" conflicts with ${existingOwner}`,
					});
				} else {
					flagOwners.set(flagName, ext.path);
				}
			}
		}

		return conflicts;
	}
}
