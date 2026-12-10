import { hasControlChar, VaultPathError } from "./types.ts";

export type FrontmatterValue = string | number | boolean | string[] | null;

export interface FrontmatterSplit {
	hasFrontmatter: boolean;
	rawYaml: string;
	body: string;
	eol: "\r\n" | "\n";
	bom?: string;
}

const YAML_KEYWORD_OR_NUMBER_REGEX =
	/^(?:true|false|yes|no|on|off|y|n|null|~|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|0x[0-9a-f]+|0o[0-7]+|[+-]?\.inf|\.nan)$/i;

export function splitFrontmatter(content: string): FrontmatterSplit {
	const eol: "\r\n" | "\n" = content.includes("\r\n") ? "\r\n" : "\n";
	const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
	const withoutBom = bom ? content.slice(1) : content;
	const match = withoutBom.match(
		/^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)([\s\S]*)$/,
	);
	if (!match) {
		return { hasFrontmatter: false, rawYaml: "", body: withoutBom, eol, bom };
	}
	return {
		hasFrontmatter: true,
		rawYaml: match[1] ?? "",
		body: match[2],
		eol,
		bom,
	};
}

export function prependAfterFrontmatter(
	content: string,
	text: string,
	afterFrontmatter = true,
): string {
	if (!afterFrontmatter) {
		if (!content) return text;
		const sep = text.endsWith("\n") ? "" : "\n";
		return `${text}${sep}${content}`;
	}

	const split = splitFrontmatter(content);
	if (!split.hasFrontmatter) {
		if (!content) return text;
		const sep = text.endsWith("\n") ? "" : "\n";
		return `${text}${sep}${content}`;
	}

	const header = split.rawYaml
		? `${split.bom ?? ""}---${split.eol}${split.rawYaml}${split.eol}---${split.eol}`
		: `${split.bom ?? ""}---${split.eol}---${split.eol}`;
	if (!split.body) {
		return `${header}${text}`;
	}
	const sep = text.endsWith("\n") ? "" : split.eol;
	return `${header}${text}${sep}${split.body}`;
}

function formatYamlScalar(value: string | number | boolean): string {
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	if (
		value === "" ||
		/[:#\-[\]{}&*!|>'"%@`?\n\r]/.test(value) ||
		/^\s|\s$/.test(value) ||
		YAML_KEYWORD_OR_NUMBER_REGEX.test(value)
	) {
		return JSON.stringify(value);
	}
	return value;
}

function formatYamlKey(key: string): string {
	if (
		/[:#[\]{}&*!|>'"%@`?\n\r]/.test(key) ||
		/^[-\s]|[\s]$/.test(key) ||
		YAML_KEYWORD_OR_NUMBER_REGEX.test(key)
	) {
		return JSON.stringify(key);
	}
	return key;
}

function serializeYamlEntry(
	key: string,
	value: string | number | boolean | string[],
	eol: string,
): string {
	const serializedKey = formatYamlKey(key);
	if (Array.isArray(value)) {
		if (value.length === 0) return `${serializedKey}: []`;
		return `${serializedKey}:${eol}${value.map((item) => `  - ${formatYamlScalar(item)}`).join(eol)}`;
	}
	return `${serializedKey}: ${formatYamlScalar(value)}`;
}

interface ParsedYamlBlock {
	order: string[];
	entries: Map<string, string>;
	extraLines: string[];
}

function matchTopLevelYamlKey(line: string): { key: string; rest: string } | null {
	if (!line || /^\s/.test(line) || line.startsWith("#") || /^-(?:\s|$)/.test(line)) {
		return null;
	}
	if (line.startsWith('"')) {
		const quoted = line.match(/^"((?:\\.|[^"\\])*)"[ \t]*:(.*)$/);
		if (!quoted) return null;
		try {
			const key = JSON.parse(`"${quoted[1]}"`) as string;
			return key ? { key, rest: quoted[2] } : null;
		} catch {
			return null;
		}
	}
	if (line.startsWith("'")) {
		const quoted = line.match(/^'((?:''|[^'])*)'[ \t]*:(.*)$/);
		if (!quoted) return null;
		const key = quoted[1].replace(/''/g, "'");
		return key ? { key, rest: quoted[2] } : null;
	}
	const plain = line.match(/^([^:\r\n]+?)[ \t]*:(.*)$/);
	if (!plain) return null;
	const key = plain[1].trim();
	if (!key) return null;
	return { key, rest: plain[2] };
}

function parseSimpleYaml(rawYaml: string, eol: string): ParsedYamlBlock {
	const lines = rawYaml ? rawYaml.split(/\r?\n/) : [];
	const order: string[] = [];
	const entries = new Map<string, string>();
	const extraLines: string[] = [];

	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		const keyMatch = matchTopLevelYamlKey(line);
		if (!keyMatch) {
			extraLines.push(line);
			i++;
			continue;
		}
		const { key, rest } = keyMatch;
		const trimmedRest = rest.trim();
		const hasInlineValue = trimmedRest.length > 0 && !trimmedRest.startsWith("#");
		const blockLines = [line];
		i++;
		while (i < lines.length) {
			const nextLine = lines[i];
			if (/^\s+/.test(nextLine) || nextLine.trim() === "") {
				blockLines.push(nextLine);
				i++;
				continue;
			}
			// Obsidian commonly serializes YAML sequences without leading indentation under an empty key.
			if (!hasInlineValue && /^-(?:\s|$)/.test(nextLine)) {
				blockLines.push(nextLine);
				i++;
				continue;
			}
			break;
		}
		while (blockLines.length > 1 && blockLines[blockLines.length - 1].trim() === "") {
			blockLines.pop();
		}
		if (!entries.has(key)) {
			order.push(key);
		}
		entries.set(key, blockLines.join(eol));
	}

	return { order, entries, extraLines };
}

export function mergeFrontmatter(
	content: string,
	updates: Record<string, FrontmatterValue>,
): string {
	const split = splitFrontmatter(content);
	const eol = split.eol;
	const parsed = parseSimpleYaml(split.rawYaml, eol);

	for (const [rawKey, value] of Object.entries(updates)) {
		const key = rawKey.trim();
		if (!key) continue;
		if (/[\r\n]/.test(key) || hasControlChar(key)) {
			throw new VaultPathError(`Invalid frontmatter key "${rawKey}"`);
		}
		if (value === null) {
			parsed.entries.delete(key);
			continue;
		}
		if (!parsed.entries.has(key)) {
			parsed.order.push(key);
		}
		parsed.entries.set(key, serializeYamlEntry(key, value, eol));
	}

	const yamlLines: string[] = [];
	for (const key of parsed.order) {
		const serialized = parsed.entries.get(key);
		if (serialized !== undefined) {
			yamlLines.push(serialized);
		}
	}
	for (const extra of parsed.extraLines) {
		if (extra.trim() !== "") {
			yamlLines.push(extra);
		}
	}

	if (yamlLines.length === 0) {
		return `${split.bom ?? ""}${split.body}`;
	}

	const bodyPrefix = split.body ? `${eol}` : "";
	return `${split.bom ?? ""}---${eol}${yamlLines.join(eol)}${eol}---${bodyPrefix}${split.body}`;
}
