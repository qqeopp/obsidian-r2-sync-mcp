import { truncateUtf16Safe } from "../vault/pdf.ts";
import { isMcpProtectedPath, isTextNotePath } from "../vault/types.ts";
import { formatShortDate } from "./helpers.ts";

const ATTACHMENT_DIR_NAME_REGEX =
	/^(attachments?|assets?|images?|imgs?|media|files|pictures|photos|uploads?)$/i;

function formatCompactBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

interface VaultTreeFile {
	name: string;
	size: number;
	updatedAt: number;
	isText: boolean;
}

interface VaultTreeDir {
	name: string;
	dirs: Map<string, VaultTreeDir>;
	files: VaultTreeFile[];
	totalFiles: number;
	totalTextFiles: number;
	totalBytes: number;
}

export function renderVaultTree(
	entries: Array<{ path: string; size: number; updated_at: number }>,
	options: {
		prefix?: string;
		maxDepth?: number;
		collapseAttachments: boolean;
		timeZone: string;
		truncatedAtLimit?: number;
		maxChars?: number;
	},
): string {
	const visible = entries.filter((e) => !isMcpProtectedPath(e.path));
	if (visible.length === 0) {
		return options.prefix
			? `Vault Tree (${options.prefix}): empty (0 files)`
			: "Vault Tree: empty (0 files)";
	}

	const normalizedPrefix = options.prefix ? options.prefix.replace(/^\/+|\/+$/g, "") : undefined;
	const prefixSlash = normalizedPrefix ? `${normalizedPrefix}/` : "";

	const root: VaultTreeDir = {
		name: "",
		dirs: new Map(),
		files: [],
		totalFiles: 0,
		totalTextFiles: 0,
		totalBytes: 0,
	};
	let totalFolders = 0;

	for (const entry of visible) {
		let relPath = entry.path;
		if (normalizedPrefix) {
			if (entry.path.startsWith(prefixSlash)) {
				relPath = entry.path.slice(prefixSlash.length);
			} else if (entry.path === normalizedPrefix) {
				const lastSlash = entry.path.lastIndexOf("/");
				relPath = lastSlash >= 0 ? entry.path.slice(lastSlash + 1) : entry.path;
			}
		}
		const parts = relPath.split("/").filter(Boolean);
		const fileName = parts.pop() ?? entry.path;
		const isText = isTextNotePath(entry.path);
		let cur = root;
		cur.totalFiles++;
		if (isText) cur.totalTextFiles++;
		cur.totalBytes += entry.size;
		for (const seg of parts) {
			let child = cur.dirs.get(seg);
			if (!child) {
				child = {
					name: seg,
					dirs: new Map(),
					files: [],
					totalFiles: 0,
					totalTextFiles: 0,
					totalBytes: 0,
				};
				cur.dirs.set(seg, child);
				totalFolders++;
			}
			cur = child;
			cur.totalFiles++;
			if (isText) cur.totalTextFiles++;
			cur.totalBytes += entry.size;
		}
		cur.files.push({
			name: fileName,
			size: entry.size,
			updatedAt: entry.updated_at,
			isText,
		});
	}

	const formatFileLine = (f: VaultTreeFile) => {
		const date = formatShortDate(f.updatedAt, options.timeZone);
		if (!f.isText || f.size >= 100 * 1024) {
			return `${f.name} (${date}, ${formatCompactBytes(f.size)})`;
		}
		return `${f.name} (${date})`;
	};

	const isCollapsibleAttachmentSubtree = (dir: VaultTreeDir): boolean => {
		if (dir.totalFiles === 0) return false;
		// Collapse nested attachment folders (e.g. attachments/2026-01/) when entire subtree has no text notes.
		if (dir.dirs.size > 0) {
			return ATTACHMENT_DIR_NAME_REGEX.test(dir.name) && dir.totalTextFiles === 0;
		}
		if (ATTACHMENT_DIR_NAME_REGEX.test(dir.name)) return true;
		const nonTextCount = dir.totalFiles - dir.totalTextFiles;
		return dir.files.length >= 8 && nonTextCount / dir.files.length >= 0.8;
	};

	const fileWord = visible.length === 1 ? "file" : "files";
	const folderWord = totalFolders === 1 ? "folder" : "folders";
	const headerPrefix = normalizedPrefix ? `${normalizedPrefix}: ` : "";
	const lines: string[] = [
		`Vault Tree (${headerPrefix}${visible.length} ${fileWord}, ${totalFolders} ${folderWord}, tz=${options.timeZone}):`,
	];

	const walk = (dir: VaultTreeDir, depth: number) => {
		const indent = "  ".repeat(depth);
		const childDirs = [...dir.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
		for (const child of childDirs) {
			const collapsible = options.collapseAttachments && isCollapsibleAttachmentSubtree(child);
			if (options.maxDepth !== undefined && depth + 1 >= options.maxDepth) {
				const collapsedSuffix = collapsible ? " — collapsed" : "";
				lines.push(
					`${indent}${child.name}/ [${child.totalFiles} ${child.totalFiles === 1 ? "file" : "files"}, ${formatCompactBytes(child.totalBytes)}${collapsedSuffix}]`,
				);
				continue;
			}

			if (collapsible) {
				if (child.totalTextFiles === 0) {
					lines.push(
						`${indent}${child.name}/ [${child.totalFiles} ${child.totalFiles === 1 ? "file" : "files"}, ${formatCompactBytes(child.totalBytes)} — collapsed]`,
					);
					continue;
				}
				const textFiles = child.files.filter((f) => f.isText);
				const nonTextFiles = child.files.filter((f) => !f.isText);
				lines.push(`${indent}${child.name}/`);
				for (const tf of textFiles.sort((a, b) => a.name.localeCompare(b.name))) {
					lines.push(`${indent}  ${formatFileLine(tf)}`);
				}
				if (nonTextFiles.length > 0) {
					const nonTextBytes = nonTextFiles.reduce((sum, f) => sum + f.size, 0);
					lines.push(
						`${indent}  [${nonTextFiles.length} non-text ${nonTextFiles.length === 1 ? "file" : "files"}, ${formatCompactBytes(nonTextBytes)} — collapsed]`,
					);
				}
				continue;
			}

			lines.push(`${indent}${child.name}/`);
			walk(child, depth + 1);
		}

		const files = [...dir.files].sort((a, b) => a.name.localeCompare(b.name));
		for (const f of files) {
			lines.push(`${indent}${formatFileLine(f)}`);
		}
	};

	walk(root, 0);

	if (options.truncatedAtLimit !== undefined) {
		lines.push(
			`... [Truncated at ${options.truncatedAtLimit} files; narrow with prefix or maxDepth=1.]`,
		);
	}

	const output = lines.join("\n");
	if (options.maxChars !== undefined && output.length > options.maxChars) {
		const suffix = `\n... [Tree output truncated at maxChars=${options.maxChars}; narrow with prefix or maxDepth.]`;
		const budget = Math.max(0, options.maxChars - suffix.length);
		return `${truncateUtf16Safe(output, budget)}${suffix}`;
	}
	return output;
}
