export interface SyncedFileEntry {
	sha256: string;
	version: number;
	size: number;
	localMtime?: number;
}

export interface SyncState {
	lastSeq: number;
	syncedFiles: Record<string, SyncedFileEntry>;
}

export interface RemoteFileChange {
	path: string;
	sha256: string;
	size: number;
	content_type: string;
	version: number;
	seq: number;
	deleted: number;
	updated_at: number;
	updated_by: string;
}

export interface RevisionInfo {
	id: number;
	path: string;
	version: number;
	sha256: string;
	size: number;
	reason: string;
	created_at: number;
	created_by: string;
}

export interface LocalFileEntry {
	path: string;
	size?: number;
	mtime?: number;
}

export interface SyncVaultStat {
	size: number;
	mtime: number;
}

export interface SyncVaultIO {
	listFiles(): Promise<string[]>;
	listEntries?(): Promise<LocalFileEntry[]>;
	stat?(path: string): Promise<SyncVaultStat | null>;
	exists(path: string): Promise<boolean>;
	readBinary(path: string): Promise<ArrayBuffer>;
	writeBinary(path: string, data: ArrayBuffer): Promise<SyncVaultStat | null | void>;
	remove(path: string): Promise<void>;
	isCaseInsensitive?(): Promise<boolean> | boolean;
}

export type ChunkProgressCallback = (done: number, total: number) => void;

export type PutFileResult =
	| { status: "ok"; file: RemoteFileChange; unchanged: boolean }
	| { status: "conflict"; current: RemoteFileChange | null };

export type DeleteFileResult =
	| { status: "ok"; file: RemoteFileChange | null; alreadyDeleted: boolean }
	| { status: "conflict"; current: RemoteFileChange | null };

export type MoveFileResult =
	| { status: "ok"; from: RemoteFileChange | null; to: RemoteFileChange }
	| { status: "conflict"; current: RemoteFileChange | null };

export interface TransportAbortOptions {
	isAborted?: () => boolean;
}

export interface SyncTransport {
	getChanges(
		sinceSeq: number,
		options?: TransportAbortOptions,
	): Promise<{
		latestSeq: number;
		hasMore: boolean;
		changes: RemoteFileChange[];
	}>;
	downloadFile(
		path: string,
		options?: {
			expectedSize?: number;
			expectedSha256?: string;
			onChunkProgress?: ChunkProgressCallback;
			isAborted?: () => boolean;
		},
	): Promise<ArrayBuffer>;
	putFile(
		path: string,
		data: ArrayBuffer,
		baseVersion?: number,
		options?: {
			sha256?: string;
			onChunkProgress?: ChunkProgressCallback;
			isAborted?: () => boolean;
		},
	): Promise<PutFileResult>;
	deleteFile(
		path: string,
		baseVersion?: number,
		options?: TransportAbortOptions,
	): Promise<DeleteFileResult>;
	moveFile?(
		fromPath: string,
		toPath: string,
		expectedFromVersion?: number,
		options?: TransportAbortOptions,
	): Promise<MoveFileResult>;
	getRevisionText?(
		path: string,
		version: number,
		options?: TransportAbortOptions,
	): Promise<string | null>;
}

export interface SyncChangedFile {
	action: "pull" | "push" | "move" | "merge" | "delete_local" | "delete_remote" | "conflict";
	path: string;
}

export type SyncLogLevel = "info" | "warn" | "error";

export interface SyncStats {
	pulled: number;
	pushed: number;
	moved: number;
	merged: number;
	deletedLocal: number;
	deletedRemote: number;
	conflicts: number;
	skippedTooLarge: number;
	quotaBlocked?: boolean;
	errors: Array<{ path: string; message: string }>;
	latestSeq: number;
	changedFiles?: SyncChangedFile[];
}

export interface SyncProgressEvent {
	phase: "connecting" | "pulling" | "deleting" | "pushing" | "done" | "error";
	current: number;
	total: number;
	currentPath?: string;
	chunkCurrent?: number;
	chunkTotal?: number;
	stats: SyncStats;
}

export interface SyncTransferEvent {
	state: "start" | "progress" | "end";
	direction: "upload" | "download";
	path: string;
	sizeBytes: number;
	chunkCurrent?: number;
	chunkTotal?: number;
}
