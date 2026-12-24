/**
 * Bounded diagnostic-log and backup-directory retention helpers shared by the
 * profile plugins. Every operation is best-effort: a missing file, a read-only
 * directory, or a Windows sharing violation never throws into the caller.
 * @module dsh-enpoi-contracts/log-file
 */
/** Default active-log cap before rotation (2 MiB). */
export declare const DEFAULT_LOG_MAX_BYTES: number;
/** Options for {@link appendCappedLog}. */
export interface CappedLogOptions {
    /** Maximum bytes kept in the active log before it rotates to `<file>.1`. */
    readonly maxBytes?: number;
}
/**
 * Append one line to a diagnostic log, rotating the active file to one older
 * `<file>.1` when the next line would exceed the cap. Best-effort: failures
 * (missing directory, Windows lock) are swallowed and never break the caller.
 * @param file - absolute log path.
 * @param line - complete line including its trailing newline.
 * @param options - optional cap override.
 * @returns whether the line was appended.
 */
export declare function appendCappedLog(file: string, line: string, options?: CappedLogOptions): boolean;
/** Options for {@link pruneDirectoryEntries}. */
export interface PruneDirectoryOptions {
    /** Number of newest entries to keep. */
    readonly keep: number;
    /** Never remove an entry modified more recently than this many milliseconds ago. */
    readonly minAgeMs?: number;
    /** Only entries whose name satisfies this predicate are candidates. */
    readonly match?: (name: string) => boolean;
    /** Maximum entries examined (bounds the scan). */
    readonly maxEntries?: number;
}
/**
 * Remove older entries from a directory, keeping the newest `keep` and never
 * removing an entry younger than `minAgeMs`. Best-effort and bounded: a
 * missing directory, an unreadable entry, or a locked file is skipped.
 * @param dir - directory whose entries are pruned.
 * @param options - retention policy.
 * @returns names of entries removed.
 */
export declare function pruneDirectoryEntries(dir: string, options: PruneDirectoryOptions): string[];
