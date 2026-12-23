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
	const split = splitFrontmatter(content);
	if (!afterFrontmatter || !split.hasFrontmatter) {
		if (!split.body) return `${split.bom ?? ""}${text}`;
		const sep = text.endsWith("\n") ? "" : split.eol;
		return `${split.bom ?? ""}${text}${sep}${split.body}`;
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
		hasControlChar(value) ||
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
		key === "..." ||
		key === "---" ||
		key.includes(",") ||
		hasControlChar(key) ||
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

type ParsedYamlItem = { type: "entry"; key: string } | { type: "extra"; line: string };

interface ParsedYamlBlock {
	items: ParsedYamlItem[];
	entries: Map<string, string>;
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
	const items: ParsedYamlItem[] = [];
	const entries = new Map<string, string>();

	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		const keyMatch = matchTopLevelYamlKey(line);
		if (!keyMatch) {
			if (line.trim() !== "") {
				items.push({ type: "extra", line });
			}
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
			items.push({ type: "entry", key });
		}
		entries.set(key, blockLines.join(eol));
	}

	return { items, entries };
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
			parsed.items.push({ type: "entry", key });
		}
		parsed.entries.set(key, serializeYamlEntry(key, value, eol));
	}

	const yamlLines: string[] = [];
	for (const item of parsed.items) {
		if (item.type === "entry") {
			const serialized = parsed.entries.get(item.key);
			if (serialized !== undefined) {
				yamlLines.push(serialized);
			}
		} else if (item.line.trim() !== "") {
			yamlLines.push(item.line);
		}
	}

	if (yamlLines.length === 0) {
		return `${split.bom ?? ""}${split.body}`;
	}

	const bodyPrefix = split.body ? `${eol}` : "";
	return `${split.bom ?? ""}---${eol}${yamlLines.join(eol)}${eol}---${bodyPrefix}${split.body}`;
}
