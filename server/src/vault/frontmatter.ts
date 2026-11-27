export type FrontmatterValue = string | number | boolean | string[] | null;

export interface FrontmatterSplit {
	hasFrontmatter: boolean;
	rawYaml: string;
	body: string;
	eol: "\r\n" | "\n";
}

export function splitFrontmatter(content: string): FrontmatterSplit {
	const eol: "\r\n" | "\n" = content.includes("\r\n") ? "\r\n" : "\n";
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
	if (!match) {
		return { hasFrontmatter: false, rawYaml: "", body: content, eol };
	}
	return {
		hasFrontmatter: true,
		rawYaml: match[1],
		body: match[2],
		eol,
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

	const header = `---${split.eol}${split.rawYaml}${split.eol}---${split.eol}`;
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
	if (value === "" || /[:#\-[\]{}&*!|>'"%@`\n\r]/.test(value) || /^\s|\s$/.test(value)) {
		return JSON.stringify(value);
	}
	return value;
}

function serializeYamlEntry(
	key: string,
	value: string | number | boolean | string[],
	eol: string,
): string {
	if (Array.isArray(value)) {
		if (value.length === 0) return `${key}: []`;
		return `${key}:${eol}${value.map((item) => `  - ${formatYamlScalar(item)}`).join(eol)}`;
	}
	return `${key}: ${formatYamlScalar(value)}`;
}

interface ParsedYamlBlock {
	order: string[];
	entries: Map<string, string>;
	extraLines: string[];
}

function parseSimpleYaml(rawYaml: string, eol: string): ParsedYamlBlock {
	const lines = rawYaml ? rawYaml.split(/\r?\n/) : [];
	const order: string[] = [];
	const entries = new Map<string, string>();
	const extraLines: string[] = [];

	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		const keyMatch = line.match(/^([A-Za-z0-9_.\-\u4e00-\u9fa5]+):(.*)$/);
		if (!keyMatch) {
			extraLines.push(line);
			i++;
			continue;
		}
		const key = keyMatch[1];
		const blockLines = [line];
		i++;
		while (i < lines.length && (/^\s+/.test(lines[i]) || lines[i].trim() === "")) {
			blockLines.push(lines[i]);
			i++;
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
		return split.body;
	}

	const bodyPrefix = split.body ? `${eol}` : "";
	return `---${eol}${yamlLines.join(eol)}${eol}---${bodyPrefix}${split.body}`;
}
