interface DiffHunk {
	baseStart: number;
	baseEnd: number;
	replacementLines: string[];
}

const MAX_TOTAL_LINES = 4000;
const MAX_DP_CELLS = 250_000;

function toLines(text: string): string[] {
	return text.length === 0 ? [] : text.split("\n");
}

function arraysEqual(a: string[], b: string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function sameHunk(a: DiffHunk, b: DiffHunk): boolean {
	return (
		a.baseStart === b.baseStart &&
		a.baseEnd === b.baseEnd &&
		arraysEqual(a.replacementLines, b.replacementLines)
	);
}

function hunksOverlap(first: DiffHunk, second: DiffHunk): boolean {
	if (first.baseStart === second.baseStart) return true;
	return second.baseStart <= first.baseEnd;
}

function countLineEndings(text: string): { crlf: number; lf: number } {
	let crlf = 0;
	let lf = 0;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) {
			if (i > 0 && text.charCodeAt(i - 1) === 13) {
				crlf++;
			} else {
				lf++;
			}
		}
	}
	return { crlf, lf };
}

function resolvePreferredEol(base: string, local: string, remote: string): "\r\n" | "\n" {
	const localCounts = countLineEndings(local);
	const baseCounts = countLineEndings(base);
	if (localCounts.crlf + localCounts.lf > 0) {
		if (localCounts.crlf > localCounts.lf) return "\r\n";
		if (localCounts.lf > localCounts.crlf) return "\n";
		return baseCounts.crlf > baseCounts.lf ? "\r\n" : "\n";
	}
	if (baseCounts.crlf + baseCounts.lf > 0) {
		return baseCounts.crlf > baseCounts.lf ? "\r\n" : "\n";
	}
	const remoteCounts = countLineEndings(remote);
	return remoteCounts.crlf > remoteCounts.lf ? "\r\n" : "\n";
}

function computeLineHunks(baseLines: string[], targetLines: string[]): DiffHunk[] | null {
	const m = baseLines.length;
	const n = targetLines.length;

	let prefix = 0;
	while (prefix < m && prefix < n && baseLines[prefix] === targetLines[prefix]) {
		prefix++;
	}

	let suffix = 0;
	while (
		suffix + prefix < m &&
		suffix + prefix < n &&
		baseLines[m - 1 - suffix] === targetLines[n - 1 - suffix]
	) {
		suffix++;
	}

	const midM = m - prefix - suffix;
	const midN = n - prefix - suffix;
	if (midM === 0 && midN === 0) return [];
	if (midM === 0 || midN === 0) {
		return [
			{
				baseStart: prefix,
				baseEnd: m - suffix,
				replacementLines: targetLines.slice(prefix, n - suffix),
			},
		];
	}

	const cols = midN + 1;
	if ((midM + 1) * cols > MAX_DP_CELLS) {
		return null;
	}
	const dp = new Uint32Array((midM + 1) * cols);
	for (let i = midM - 1; i >= 0; i--) {
		const rowOffset = i * cols;
		const nextRowOffset = (i + 1) * cols;
		const bLine = baseLines[prefix + i];
		for (let j = midN - 1; j >= 0; j--) {
			if (bLine === targetLines[prefix + j]) {
				dp[rowOffset + j] = (dp[nextRowOffset + j + 1] ?? 0) + 1;
			} else {
				const down = dp[nextRowOffset + j] ?? 0;
				const right = dp[rowOffset + j + 1] ?? 0;
				dp[rowOffset + j] = down >= right ? down : right;
			}
		}
	}

	const matches: Array<[number, number]> = [];
	let i = 0;
	let j = 0;
	while (i < midM && j < midN) {
		if (baseLines[prefix + i] === targetLines[prefix + j]) {
			matches.push([prefix + i, prefix + j]);
			i++;
			j++;
		} else if ((dp[(i + 1) * cols + j] ?? 0) >= (dp[i * cols + j + 1] ?? 0)) {
			i++;
		} else {
			j++;
		}
	}
	matches.push([m - suffix, n - suffix]);

	const hunks: DiffHunk[] = [];
	let curBase = prefix;
	let curTarget = prefix;
	for (const [matchBase, matchTarget] of matches) {
		if (curBase < matchBase || curTarget < matchTarget) {
			hunks.push({
				baseStart: curBase,
				baseEnd: matchBase,
				replacementLines: targetLines.slice(curTarget, matchTarget),
			});
		}
		curBase = matchBase + 1;
		curTarget = matchTarget + 1;
	}

	return hunks;
}

export function isMergeableTextFile(path: string): boolean {
	const lower = path.toLowerCase();
	return (
		lower.endsWith(".md") ||
		lower.endsWith(".txt") ||
		lower.endsWith(".css") ||
		lower.endsWith(".yaml") ||
		lower.endsWith(".yml")
	);
}

export function threeWayMerge(
	base: string,
	local: string,
	remote: string,
): { merged: string; hasConflict: boolean } {
	const eol = resolvePreferredEol(base, local, remote);
	const normBase = base.replace(/\r\n/g, "\n");
	const normLocal = local.replace(/\r\n/g, "\n");
	const normRemote = remote.replace(/\r\n/g, "\n");

	if (normLocal === normRemote) {
		if (local === remote) {
			return { merged: local, hasConflict: false };
		}
		// Only line endings differed; prefer base's EOL (or remote's) to prevent EOL ping-pong.
		const baseCounts = countLineEndings(base);
		if (baseCounts.crlf + baseCounts.lf > 0) {
			const baseEol = baseCounts.crlf > baseCounts.lf ? "\r\n" : "\n";
			return { merged: normRemote.replace(/\n/g, baseEol), hasConflict: false };
		}
		return { merged: remote, hasConflict: false };
	}
	if (normLocal === normBase) {
		return { merged: normRemote.replace(/\n/g, eol), hasConflict: false };
	}
	if (normRemote === normBase) {
		return { merged: normLocal.replace(/\n/g, eol), hasConflict: false };
	}

	const baseLines = toLines(normBase);
	const localLines = toLines(normLocal);
	const remoteLines = toLines(normRemote);

	if (baseLines.length + localLines.length + remoteLines.length > MAX_TOTAL_LINES) {
		return { merged: "", hasConflict: true };
	}

	const localHunks = computeLineHunks(baseLines, localLines);
	if (localHunks === null) {
		return { merged: "", hasConflict: true };
	}
	const remoteHunks = computeLineHunks(baseLines, remoteLines);
	if (remoteHunks === null) {
		return { merged: "", hasConflict: true };
	}

	const outLines: string[] = [];
	let baseIdx = 0;
	let li = 0;
	let ri = 0;

	const emitBaseUntil = (limit: number) => {
		while (baseIdx < limit && baseIdx < baseLines.length) {
			const line = baseLines[baseIdx];
			if (line !== undefined) {
				outLines.push(line);
			}
			baseIdx++;
		}
	};

	while (li < localHunks.length || ri < remoteHunks.length) {
		const lh = li < localHunks.length ? (localHunks[li] ?? null) : null;
		const rh = ri < remoteHunks.length ? (remoteHunks[ri] ?? null) : null;

		if (lh && rh) {
			if (lh.baseStart <= rh.baseStart) {
				if (hunksOverlap(lh, rh)) {
					if (!sameHunk(lh, rh)) {
						return { merged: "", hasConflict: true };
					}
					emitBaseUntil(lh.baseStart);
					outLines.push(...lh.replacementLines);
					baseIdx = lh.baseEnd;
					li++;
					ri++;
					continue;
				}
				emitBaseUntil(lh.baseStart);
				outLines.push(...lh.replacementLines);
				baseIdx = lh.baseEnd;
				li++;
				continue;
			}

			if (hunksOverlap(rh, lh)) {
				return { merged: "", hasConflict: true };
			}
			emitBaseUntil(rh.baseStart);
			outLines.push(...rh.replacementLines);
			baseIdx = rh.baseEnd;
			ri++;
			continue;
		}

		const next = lh ?? rh;
		if (!next) break;
		emitBaseUntil(next.baseStart);
		outLines.push(...next.replacementLines);
		baseIdx = next.baseEnd;
		if (lh) li++;
		else ri++;
	}

	emitBaseUntil(baseLines.length);
	return { merged: outLines.join(eol), hasConflict: false };
}
