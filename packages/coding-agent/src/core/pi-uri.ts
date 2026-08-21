const PI_URI_RE = /^pi:\/\/([^/?#]*)(\/[^?#]*)?(?:\?([^#]*))?(?:#(.*))?$/i;
const GLOB_RE = /[*?[\]{}]/;

function decode(value: string, input: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		throw new Error(`Invalid percent encoding in Pi URI: ${input}`);
	}
}

function queryRecord(value: string | undefined): Readonly<Record<string, string | readonly string[]>> {
	const result: Record<string, string | readonly string[]> = {};
	for (const [key, item] of new URLSearchParams(value)) {
		const previous = result[key];
		result[key] = previous === undefined ? item : Array.isArray(previous) ? [...previous, item] : [previous, item];
	}
	return result;
}

/** Parsed, canonical `pi://` resource identifier. */
export class PiUri {
	readonly kind: string;
	readonly locator: string;
	readonly encodedLocator: string;
	readonly query: Readonly<Record<string, string | readonly string[]>>;
	readonly fragment?: string;

	private constructor(
		kind: string,
		locator: string,
		encodedLocator: string,
		query: Readonly<Record<string, string | readonly string[]>>,
		fragment?: string,
	) {
		this.kind = kind;
		this.locator = locator;
		this.encodedLocator = encodedLocator;
		this.query = query;
		this.fragment = fragment;
	}

	static parse(input: string): PiUri | undefined {
		const match = input.match(PI_URI_RE);
		if (!match) return undefined;
		const encodedLocator = match[2]?.slice(1) ?? "";
		return new PiUri(
			decode(match[1], input).toLowerCase() || "docs",
			decode(encodedLocator, input),
			encodedLocator,
			queryRecord(match[3]),
			match[4] === undefined ? undefined : decode(match[4], input),
		);
	}

	static fromRef(ref: string): PiUri {
		const separator = ref.indexOf(":");
		if (separator <= 0 || separator === ref.length - 1) throw new Error(`Invalid resource reference: ${ref}`);
		const kind = ref.slice(0, separator).toLowerCase();
		const locator = ref === "docs:root" ? "" : ref.slice(separator + 1);
		return PiUri.fromParts(kind, locator);
	}

	static fromParts(kind: string, locator = ""): PiUri {
		return new PiUri(kind, locator, encodeURI(locator).replaceAll("?", "%3F").replaceAll("#", "%23"), {});
	}

	get hasGlob(): boolean {
		return GLOB_RE.test(this.kind) || GLOB_RE.test(this.locator);
	}

	toString(): string {
		const query = new URLSearchParams();
		for (const [key, value] of Object.entries(this.query)) {
			for (const item of Array.isArray(value) ? value : [value]) query.append(key, item);
		}
		const suffix = query.size > 0 ? `?${query}` : "";
		const fragment = this.fragment === undefined ? "" : `#${encodeURIComponent(this.fragment)}`;
		return `pi://${this.kind}${this.encodedLocator ? `/${this.encodedLocator}` : ""}${suffix}${fragment}`;
	}
}
