/**
 * Sync logic of the Local Replica, kept free of the `vscode` API so it can be tested alone.
 *
 * Every decision compares three versions of a file: the local one, the remote one, and the
 * "base" (the content both sides held after the last successful sync). The base is stored on
 * disk, so a window reload does not lose it. Local content that differs from the base is never
 * written over without a backup copy, and never without a decision that takes it into account.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as DiffMatchPatch from 'diff-match-patch';

/** One side of the replica. Paths are relative, start with '/' and use '/' as separator. */
export interface ReplicaSide {
    /** All files, without those (and the folders) for which `skip` returns true. */
    list(skip: (relPath: string) => boolean): Promise<string[]>;
    /** The content, or `undefined` when the file does not exist. Throws when reading fails. */
    read(relPath: string): Promise<Uint8Array | undefined>;
    /** Creates or replaces the file, with its parent folders. */
    write(relPath: string, content: Uint8Array): Promise<void>;
    remove(relPath: string): Promise<void>;
    /** Removes the folder when it exists and holds nothing. */
    removeDirIfEmpty(relPath: string): Promise<void>;
    /** Whether the path lies in a folder that is a project of its own, and so is not synced. */
    isNested?(relPath: string): Promise<boolean>;
}

export type Decision =
    | 'none'            // nothing to do
    | 'set-base'        // both sides hold the same content, record it
    | 'forget-base'     // the file is gone on both sides
    | 'pull'            // remote -> local
    | 'push'            // local -> remote
    | 'merge'           // both changed
    | 'conflict'        // cannot be decided without the user
    | 'upload'          // local file that the remote never had
    | 'delete-local'    // removed remotely, local unchanged
    | 'delete-remote';  // removed locally, remote unchanged

/** The sync decision for one file, from the hashes of base, local and remote (`undefined` = absent). */
export function decide(base?: string, local?: string, remote?: string): Decision {
    if (local===undefined && remote===undefined) {
        return base===undefined ? 'none' : 'forget-base';
    }
    if (local!==undefined && remote!==undefined) {
        if (local===remote) { return base===local ? 'none' : 'set-base'; }
        if (base===undefined) { return 'conflict'; }
        if (local===base) { return 'pull'; }
        if (remote===base) { return 'push'; }
        return 'merge';
    }
    if (local===undefined) {
        // only the remote has the file
        return base!==undefined && remote===base ? 'delete-remote' : 'pull';
    }
    // only the local side has the file
    if (base===undefined) { return 'upload'; }
    return local===base ? 'delete-local' : 'conflict';
}

/** A relative path that stays inside its root: '/a/b', without '..', '.', empty or odd segments. */
export function isSafePath(relPath: string): boolean {
    if (!relPath.startsWith('/') || /[\\\0]/.test(relPath)) { return false; }
    return relPath.slice(1).split('/').every(part => part!=='' && part!=='.' && part!=='..');
}

/** Folders a project must never write into, whatever the ignore patterns say. */
const PROTECTED_FOLDERS = ['.git', '.vscode', '.overleaf'];
function isProtectedPath(relPath: string): boolean {
    const parts = relPath.toLowerCase().split('/');
    return PROTECTED_FOLDERS.some(folder => parts.includes(folder));
}

export function hashOf(content: Uint8Array): string {
    return crypto.createHash('sha256').update(content).digest('hex');
}

/** Text that survives a decode/encode round trip. Anything else is never merged. */
export function isText(content: Uint8Array): boolean {
    if (content.includes(0)) { return false; }
    try {
        new TextDecoder('utf-8', {fatal: true}).decode(content);
        return true;
    } catch {
        return false;
    }
}

interface Hunk { start: number, end: number, lines: string[] }

/** The changes from `base` to `other` as replaced ranges of base lines. */
function lineHunks(base: string, other: string): {baseLines: string[], hunks: Hunk[]} {
    const dmp = new DiffMatchPatch();
    const {chars1, chars2, lineArray} = dmp.diff_linesToChars_(base, other);
    const linesOf = (chars: string) => [...chars].map(char => lineArray[char.charCodeAt(0)]);
    const hunks: Hunk[] = [];
    let position = 0, open: Hunk | undefined;
    for (const [operation, chars] of dmp.diff_main(chars1, chars2, false)) {
        if (operation===0) {
            position += chars.length;
            open = undefined;
            continue;
        }
        if (open===undefined) {
            open = {start: position, end: position, lines: []};
            hunks.push(open);
        }
        if (operation===-1) {
            position += chars.length;
            open.end = position;
        } else {
            open.lines.push(...linesOf(chars));
        }
    }
    return {baseLines: linesOf(chars1), hunks};
}

/**
 * Three-way merge of text, by lines. Returns `undefined` when the local and the remote
 * changes touch the same or neighbouring lines: such a file is a conflict, never a guess.
 */
export function merge3(base: string, local: string, remote: string): string | undefined {
    const {baseLines, hunks: localHunks} = lineHunks(base, local);
    const {hunks: remoteHunks} = lineHunks(base, remote);
    const same = (a: Hunk, b: Hunk) => a.start===b.start && a.end===b.end && a.lines.join('')===b.lines.join('');
    const hunks = [...localHunks];
    for (const hunk of remoteHunks) {
        if (localHunks.some(other => same(hunk, other))) { continue; } // the same change on both sides
        if (localHunks.some(other => hunk.start<=other.end && other.start<=hunk.end)) { return undefined; }
        hunks.push(hunk);
    }
    const merged = [...baseLines];
    for (const hunk of hunks.sort((a, b) => b.start - a.start)) {
        merged.splice(hunk.start, hunk.end - hunk.start, ...hunk.lines);
    }
    return merged.join('');
}

/** A local folder as a replica side. */
export class LocalFolderSide implements ReplicaSide {
    constructor(private readonly root: string) {}

    private abs(relPath: string) {
        if (!isSafePath(relPath)) { throw new Error(`"${relPath}" is not a path inside the folder.`); }
        return path.join(this.root, ...relPath.split('/'));
    }

    /**
     * The absolute path of a file that is really inside the folder: neither the file nor one
     * of its folders is a symbolic link. Returns `undefined` for a file behind a link.
     */
    private async inside(relPath: string): Promise<string | undefined> {
        const file = this.abs(relPath);
        const parts = relPath.slice(1).split('/');
        for (let depth=1; depth<=parts.length; depth++) {
            const stat = await fs.promises.lstat(path.join(this.root, ...parts.slice(0, depth))).catch(() => undefined);
            if (stat===undefined) { break; } // the rest does not exist yet
            if (stat.isSymbolicLink()) { return undefined; }
        }
        return file;
    }

    async list(skip: (relPath: string) => boolean): Promise<string[]> {
        const files: string[] = [];
        const queue = ['/'];
        while (queue.length!==0) {
            const dir = queue.shift()!;
            let entries: fs.Dirent[];
            try {
                entries = await fs.promises.readdir(path.join(this.root, ...dir.split('/')), {withFileTypes: true});
            } catch (error: any) {
                if (error?.code==='ENOENT') { continue; }
                throw error;
            }
            for (const entry of entries) {
                const relPath = dir + entry.name;
                if (skip(relPath)) { continue; }
                if (entry.isDirectory()) {
                    if (!await this.isProject(relPath)) { queue.push(relPath + '/'); }
                } else if (entry.isFile()) {
                    files.push(relPath);
                }
                // a symbolic link is never synced: it may point outside the folder
            }
        }
        return files;
    }

    /** A folder with its own git repository or its own replica settings is another project. */
    private async isProject(relDir: string): Promise<boolean> {
        for (const marker of ['.git', '.overleaf/settings.json']) {
            if (await fs.promises.stat(path.join(this.abs(relDir), marker)).then(() => true, () => false)) { return true; }
        }
        return false;
    }

    async isNested(relPath: string): Promise<boolean> {
        const parts = relPath.split('/').filter(part => part!=='');
        for (let depth=1; depth<=parts.length; depth++) {
            if (await this.isProject('/' + parts.slice(0, depth).join('/'))) { return true; }
        }
        return false;
    }

    async read(relPath: string): Promise<Uint8Array | undefined> {
        try {
            const file = await this.inside(relPath);
            return file===undefined ? undefined : await fs.promises.readFile(file);
        } catch (error: any) {
            if (error?.code==='ENOENT' || error?.code==='EISDIR' || error?.code==='ENOTDIR') { return undefined; }
            throw error;
        }
    }

    async write(relPath: string, content: Uint8Array): Promise<void> {
        const file = await this.inside(relPath);
        if (file===undefined) { throw new Error(`"${relPath}" is behind a symbolic link and is not written.`); }
        await fs.promises.mkdir(path.dirname(file), {recursive: true});
        await fs.promises.writeFile(file, content);
    }

    async remove(relPath: string): Promise<void> {
        const file = await this.inside(relPath);
        if (file!==undefined) { await fs.promises.rm(file, {force: true}); }
    }

    async removeDirIfEmpty(relPath: string): Promise<void> {
        try {
            const dir = await this.inside(relPath);
            if (dir!==undefined) { await fs.promises.rmdir(dir); }
        } catch {
            // not a folder, not empty, or already gone
        }
    }
}

/** The local file no longer holds the content a sync decision was made on. */
class LocalChangedError extends Error {
    constructor(relPath: string) { super(`"${relPath}" changed locally while it was synced.`); }
}

interface BaseEntry { hash: string, text: boolean }

/**
 * The last synced content of every file, kept on disk.
 * The index holds a hash per file; the content itself is kept only for text (it is needed to merge).
 */
export class BaseStore {
    static readonly maxTextSize = 4 * 1024 * 1024;
    private files?: {[relPath: string]: BaseEntry};
    private writing: Promise<void> = Promise.resolve();

    constructor(private readonly dir: string) {}

    private get indexFile() { return path.join(this.dir, 'index.json'); }
    private blobFile(hash: string) { return path.join(this.dir, 'blobs', hash); }

    private async load() {
        if (this.files===undefined) {
            try {
                const index = JSON.parse(await fs.promises.readFile(this.indexFile, 'utf-8'));
                const files = (index?.version===1 && typeof index.files==='object' && index.files) || {};
                // the index is a file on disk: take only entries of the expected shape
                this.files = {};
                for (const [relPath, entry] of Object.entries<any>(files)) {
                    if (isSafePath(relPath) && typeof entry?.hash==='string' && /^[0-9a-f]{64}$/.test(entry.hash)) {
                        this.files[relPath] = {hash: entry.hash, text: entry.text===true};
                    }
                }
            } catch {
                // no index yet, or an unreadable one: every file is then treated as never synced
                this.files = {};
            }
        }
        return this.files!;
    }

    private save(): Promise<void> {
        this.writing = this.writing.catch(() => {}).then(async () => {
            await fs.promises.mkdir(this.dir, {recursive: true});
            const tmpFile = this.indexFile + '.tmp';
            await fs.promises.writeFile(tmpFile, JSON.stringify({version: 1, files: this.files}));
            await fs.promises.rename(tmpFile, this.indexFile);
        });
        return this.writing;
    }

    private async dropBlobIfUnused(hash: string) {
        const files = await this.load();
        if (!Object.values(files).some(entry => entry.hash===hash)) {
            await fs.promises.rm(this.blobFile(hash), {force: true});
        }
    }

    async paths(): Promise<string[]> {
        return Object.keys(await this.load());
    }

    async hash(relPath: string): Promise<string | undefined> {
        return (await this.load())[relPath]?.hash;
    }

    /** The base text of a file, or `undefined` when it is not kept (binary, too large, or lost). */
    async text(relPath: string): Promise<string | undefined> {
        const entry = (await this.load())[relPath];
        if (!entry?.text) { return undefined; }
        try {
            const content = await fs.promises.readFile(this.blobFile(entry.hash));
            return hashOf(content)===entry.hash ? new TextDecoder().decode(content) : undefined;
        } catch {
            return undefined;
        }
    }

    async set(relPath: string, content: Uint8Array) {
        const files = await this.load();
        const previous = files[relPath];
        const hash = hashOf(content);
        const text = content.length<=BaseStore.maxTextSize && isText(content);
        if (previous?.hash===hash && previous.text===text) { return; }
        if (text) {
            await fs.promises.mkdir(path.join(this.dir, 'blobs'), {recursive: true});
            await fs.promises.writeFile(this.blobFile(hash), content);
        }
        files[relPath] = {hash, text};
        await this.save();
        if (previous && previous.hash!==hash) { await this.dropBlobIfUnused(previous.hash); }
    }

    async delete(relPath: string) {
        const files = await this.load();
        const previous = files[relPath];
        if (previous===undefined) { return; }
        delete files[relPath];
        await this.save();
        await this.dropBlobIfUnused(previous.hash);
    }
}

export type Outcome =
    | Decision
    | 'ignored'          // matches an ignore pattern
    | 'paused'           // an unresolved conflict holds the file
    | 'held-upload'      // an upload that waits for the user
    | 'held-delete';     // a remote deletion that waits for the user

export interface SyncReport {
    /** Files that were looked at. */
    total: number,
    /** Files left unchanged on both sides until the user chooses a version. */
    conflicts: string[],
    /** Files that could not be synced; both sides keep their content. */
    failed: {path: string, error: string}[],
    /** Local files the remote never had. They are uploaded by `upload`. */
    heldUploads: string[],
    /** Files deleted locally while not connected. See `deleteRemote` and `restoreLocal`. */
    heldDeletes: string[],
    cancelled: boolean,
}

export interface ReplicaSyncOptions {
    local: ReplicaSide,
    remote: ReplicaSide,
    /** Folder for the base, backups and conflict copies: `<replica>/.overleaf`. */
    stateDir: string,
    /** Relative path of `stateDir` inside the replica, never synced. Default '/.overleaf'. */
    statePath?: string,
    isIgnored: (relPath: string) => boolean,
    /** A changed file is synced once no further change was reported for this long. */
    settleMs?: number,
    /** A full sync tries the files that failed once more, after this long. */
    retryDelayMs?: number,
    /** How many backup and conflict folders are kept. */
    keepFolders?: number,
    onConflict?: (relPath: string) => void,
    onError?: (relPath: string, error: unknown) => void,
    log?: (message: string) => void,
}

export class ReplicaSyncEngine {
    readonly base: BaseStore;
    private readonly local: ReplicaSide;
    private readonly remote: ReplicaSide;
    private readonly statePath: string;
    private readonly settleMs: number;
    private readonly stamp: string;
    private readonly queues: Map<string, Promise<unknown>> = new Map();
    private readonly timers: Map<string, ReturnType<typeof setTimeout>> = new Map();
    private readonly conflictFiles: Set<string> = new Set();
    private readonly backedUp: Set<string> = new Set();
    private pending = 0;
    private idleWaiters: (() => void)[] = [];
    private disposed = false;

    constructor(private readonly options: ReplicaSyncOptions) {
        this.local = options.local;
        this.remote = options.remote;
        this.statePath = options.statePath ?? '/.overleaf';
        this.settleMs = options.settleMs ?? 300;
        this.base = new BaseStore(path.join(options.stateDir, 'sync-base'));
        this.stamp = new Date().toISOString().replace(/[:.]/g, '-');
    }

    /** Files with an unresolved conflict. Nothing is pushed or pulled for them. */
    get conflicts(): string[] { return [...this.conflictFiles].sort(); }

    /** Where the copies of this session's conflicts are. */
    get conflictDir(): string { return path.join(this.options.stateDir, 'conflicts', this.stamp); }

    /** Where the backups of this session are. */
    get backupDir(): string { return path.join(this.options.stateDir, 'backups', this.stamp); }

    private skip = (relPath: string): boolean => {
        // a name from the remote must never lead outside the local folder
        if (!isSafePath(relPath) || isProtectedPath(relPath)) { return true; }
        return relPath===this.statePath || relPath.startsWith(this.statePath + '/') || this.options.isIgnored(relPath);
    };

    private log(message: string) { this.options.log?.(message); }

    /** Whether the path belongs to another project that lives inside the local folder. */
    async isNested(relPath: string): Promise<boolean> {
        return await this.local.isNested?.(relPath) ?? false;
    }

    /** Runs the operations of one file one after another. */
    private enqueue<T>(relPath: string, operation: () => Promise<T>): Promise<T> {
        this.pending++;
        const previous = this.queues.get(relPath) ?? Promise.resolve();
        const next = previous.catch(() => {}).then(operation);
        const settled = next.catch(() => {}).then(() => {
            if (this.queues.get(relPath)===settled) { this.queues.delete(relPath); }
            this.pending--;
            this.checkIdle();
        });
        this.queues.set(relPath, settled);
        return next;
    }

    private checkIdle() {
        if (this.pending===0 && this.timers.size===0) {
            const waiters = this.idleWaiters;
            this.idleWaiters = [];
            waiters.forEach(resolve => resolve());
        }
    }

    /** Resolves once no reported change waits and no file is being synced. */
    idle(): Promise<void> {
        if (this.pending===0 && this.timers.size===0) { return Promise.resolve(); }
        return new Promise(resolve => this.idleWaiters.push(resolve));
    }

    dispose() {
        this.disposed = true;
        this.timers.forEach(timer => clearTimeout(timer));
        this.timers.clear();
        this.checkIdle();
    }

    private async copyTo(dir: string, relPath: string, suffix: string, content: Uint8Array): Promise<string> {
        let file = path.join(dir, ...relPath.split('/')) + suffix;
        await fs.promises.mkdir(path.dirname(file), {recursive: true});
        for (let n=1; await fs.promises.stat(file).then(() => true, () => false); n++) {
            file = path.join(dir, ...relPath.split('/')) + `.~${n}` + suffix;
        }
        await fs.promises.writeFile(file, content);
        return file;
    }

    /**
     * Keeps a copy of local content before it is replaced or removed.
     * Content equal to the base was synced before, so one copy per file and session is kept.
     * Any other content is always copied.
     */
    private async backup(relPath: string, content: Uint8Array, equalsBase: boolean) {
        if (equalsBase && this.backedUp.has(relPath)) { return; }
        if (this.backedUp.size===0) { await this.prune('backups'); }
        await this.copyTo(this.backupDir, relPath, '', content);
        this.backedUp.add(relPath);
    }

    private async prune(kind: 'backups' | 'conflicts') {
        const keep = this.options.keepFolders ?? 30;
        const dir = path.join(this.options.stateDir, kind);
        try {
            const names = (await fs.promises.readdir(dir)).sort();
            for (const name of names.slice(0, Math.max(0, names.length - keep + 1))) {
                await fs.promises.rm(path.join(dir, name), {recursive: true, force: true});
            }
        } catch {
            // nothing to prune
        }
    }

    private async recordConflict(relPath: string, local?: Uint8Array, remote?: Uint8Array) {
        if (this.conflictFiles.size===0) { await this.prune('conflicts'); }
        if (local!==undefined) { await this.copyTo(this.conflictDir, relPath, '.local', local); }
        if (remote!==undefined) { await this.copyTo(this.conflictDir, relPath, '.remote', remote); }
        this.conflictFiles.add(relPath);
        this.log(`[conflict] "${relPath}"`);
        this.options.onConflict?.(relPath);
    }

    /**
     * Writes `content` to the remote, checks what the remote holds afterwards, and makes the
     * local file and the base equal to it. `local` is what the local file holds now.
     */
    private async push(relPath: string, content: Uint8Array, local: Uint8Array | undefined, remoteBefore: Uint8Array | undefined) {
        await this.remote.write(relPath, content);
        const remoteAfter = await this.remote.read(relPath);
        if (remoteAfter===undefined) {
            throw new Error(`"${relPath}" is not on the remote after it was sent.`);
        }
        const sent = hashOf(content), after = hashOf(remoteAfter);
        if (after!==sent) {
            if (remoteBefore!==undefined && after===hashOf(remoteBefore)) {
                throw new Error(`The remote did not take the change of "${relPath}".`);
            }
            if (!isText(remoteAfter)) {
                throw new Error(`The remote holds other content for "${relPath}" than the one sent.`);
            }
            // the remote combined the change with one of its own: its result is the synced content
        }
        if (local===undefined || hashOf(local)!==after) {
            await this.replaceLocal(relPath, local, remoteAfter, false);
        }
        await this.base.set(relPath, remoteAfter);
    }

    /**
     * Replaces or removes the local file, after a check that it still holds what the decision
     * was made on, and after a backup. A file that changed in between is left as it is.
     */
    private async replaceLocal(relPath: string, expected: Uint8Array | undefined, content: Uint8Array | undefined, equalsBase: boolean) {
        const current = await this.local.read(relPath);
        if ((current && hashOf(current))!==(expected && hashOf(expected))) {
            throw new LocalChangedError(relPath);
        }
        if (current!==undefined) { await this.backup(relPath, current, equalsBase); }
        if (content===undefined) {
            await this.local.remove(relPath);
        } else {
            await this.local.write(relPath, content);
        }
    }

    /** Syncs one file. With `hold`, uploads of new files and remote deletions wait for the user. */
    private async syncFile(relPath: string, hold: boolean, changedSide?: 'local' | 'remote'): Promise<Outcome> {
        for (let attempt=0; ; attempt++) {
            try {
                return await this.syncFileOnce(relPath, hold, changedSide);
            } catch (error) {
                // the local file changed while it was synced: decide again on its new content
                if (!(error instanceof LocalChangedError) || attempt>=3) { throw error; }
            }
        }
    }

    private async syncFileOnce(relPath: string, hold: boolean, changedSide?: 'local' | 'remote'): Promise<Outcome> {
        if (this.skip(relPath)) { return 'ignored'; }
        if (this.conflictFiles.has(relPath)) { return 'paused'; }
        if (await this.isNested(relPath)) { return 'ignored'; }

        const baseHash = await this.base.hash(relPath);
        // A reported change that left the content equal to the base is the echo of a sync.
        let local: Uint8Array | undefined, remote: Uint8Array | undefined;
        if (changedSide==='remote') {
            remote = await this.remote.read(relPath);
            if ((remote && hashOf(remote))===baseHash) { return 'none'; }
            local = await this.local.read(relPath);
        } else {
            local = await this.local.read(relPath);
            if (changedSide==='local' && (local && hashOf(local))===baseHash) { return 'none'; }
            remote = await this.remote.read(relPath);
        }
        const localHash = local && hashOf(local), remoteHash = remote && hashOf(remote);

        const decision = decide(baseHash, localHash, remoteHash);
        if (decision!=='none' && decision!=='conflict') { this.log(`[${decision}] "${relPath}"`); }
        switch (decision) {
            case 'none':
                return decision;
            case 'set-base':
                await this.base.set(relPath, local!);
                return decision;
            case 'forget-base':
                await this.base.delete(relPath);
                return decision;
            case 'pull':
                await this.replaceLocal(relPath, local, remote!, true);
                await this.base.set(relPath, remote!);
                return decision;
            case 'push':
                await this.push(relPath, local!, local, remote);
                return decision;
            case 'upload':
                if (hold) { return 'held-upload'; }
                await this.push(relPath, local!, local, undefined);
                return decision;
            case 'delete-local':
                await this.replaceLocal(relPath, local, undefined, false);
                await this.base.delete(relPath);
                return decision;
            case 'delete-remote':
                if (hold) { return 'held-delete'; }
                await this.remote.remove(relPath);
                await this.base.delete(relPath);
                return decision;
            case 'merge': {
                const baseText = await this.base.text(relPath);
                if (baseText!==undefined && isText(local!) && isText(remote!)) {
                    const merged = merge3(baseText, new TextDecoder().decode(local!), new TextDecoder().decode(remote!));
                    if (merged!==undefined) {
                        await this.push(relPath, new TextEncoder().encode(merged), local, remote);
                        return decision;
                    }
                }
                await this.recordConflict(relPath, local, remote);
                return 'conflict';
            }
            case 'conflict':
                await this.recordConflict(relPath, local, remote);
                return decision;
        }
    }

    /**
     * Syncs every file of both sides. Uploads of local files the remote never had, and remote
     * deletions of files that were removed locally, are not done: they are listed in the report.
     */
    async syncAll(control?: {isCancelled?: () => boolean, onProgress?: (relPath: string, index: number, total: number) => void}): Promise<SyncReport> {
        const report: SyncReport = {total: 0, conflicts: [], failed: [], heldUploads: [], heldDeletes: [], cancelled: false};
        const remoteFiles = await this.remote.list(this.skip);
        if (control?.isCancelled?.()) { return {...report, cancelled: true}; }
        const localFiles = await this.local.list(this.skip);
        const baseFiles = (await this.base.paths()).filter(relPath => !this.skip(relPath));
        const files = [...new Set([...remoteFiles, ...localFiles, ...baseFiles])].sort();

        report.total = files.length;
        this.log(`[sync] ${files.length} files (${remoteFiles.length} remote, ${localFiles.length} local, ${baseFiles.length} synced before)`);
        const syncOne = async (relPath: string): Promise<string | undefined> => {
            try {
                const outcome = await this.enqueue(relPath, () => this.syncFile(relPath, true));
                if (outcome==='held-upload') { report.heldUploads.push(relPath); }
                if (outcome==='held-delete') { report.heldDeletes.push(relPath); }
                return undefined;
            } catch (error) {
                const message = String((error as Error)?.message ?? error);
                this.log(`[failed] "${relPath}": ${message}`);
                return message;
            }
        };
        const retry: string[] = [];
        for (let i=0; i<files.length; i++) {
            const relPath = files[i];
            if (control?.isCancelled?.()) { report.cancelled = true; break; }
            control?.onProgress?.(relPath, i, files.length);
            if (await syncOne(relPath)!==undefined) { retry.push(relPath); }
        }
        // a failure is often a short loss of the connection: try those files once more
        if (retry.length!==0 && !report.cancelled) {
            await new Promise(resolve => setTimeout(resolve, this.options.retryDelayMs ?? 3000));
        }
        for (const relPath of retry) {
            if (control?.isCancelled?.()) { report.cancelled = true; break; }
            const error = await syncOne(relPath);
            if (error!==undefined) { report.failed.push({path: relPath, error}); }
        }
        report.conflicts = this.conflicts;
        this.log(`[sync] ${report.cancelled ? 'cancelled' : 'done'}: ${report.conflicts.length} conflicts, ${report.failed.length} failed, ${report.heldUploads.length} uploads and ${report.heldDeletes.length} deletions wait for an answer`);
        return report;
    }

    private async runAll(files: string[], operation: (relPath: string) => Promise<unknown>) {
        const failed: {path: string, error: string}[] = [];
        for (const relPath of files) {
            try {
                await this.enqueue(relPath, () => operation(relPath));
            } catch (error) {
                failed.push({path: relPath, error: String((error as Error)?.message ?? error)});
            }
        }
        return failed;
    }

    /** Uploads the files `syncAll` reported in `heldUploads`. */
    upload(files: string[]) {
        return this.runAll(files, relPath => this.syncFile(relPath, false));
    }

    /** Deletes on the remote the files `syncAll` reported in `heldDeletes`. */
    deleteRemote(files: string[]) {
        return this.runAll(files, relPath => this.syncFile(relPath, false));
    }

    /** Brings back, from the remote, the files `syncAll` reported in `heldDeletes`. */
    restoreLocal(files: string[]) {
        return this.runAll(files, async relPath => {
            if (await this.local.read(relPath)!==undefined) { return; }
            const remote = await this.remote.read(relPath);
            if (remote===undefined) { return this.base.delete(relPath); }
            await this.replaceLocal(relPath, undefined, remote, false);
            await this.base.set(relPath, remote);
        });
    }

    /** Ends a conflict by keeping the local or the remote version on both sides. */
    resolveConflict(relPath: string, keep: 'local' | 'remote'): Promise<void> {
        return this.enqueue(relPath, async () => {
            if (!this.conflictFiles.has(relPath)) { return; }
            const local = await this.local.read(relPath);
            const remote = await this.remote.read(relPath);
            if (keep==='local') {
                if (local===undefined) {
                    if (remote!==undefined) { await this.remote.remove(relPath); }
                    await this.base.delete(relPath);
                } else if (remote===undefined || hashOf(remote)!==hashOf(local)) {
                    await this.push(relPath, local, local, remote);
                } else {
                    await this.base.set(relPath, local);
                }
            } else {
                if (remote===undefined) {
                    await this.replaceLocal(relPath, local, undefined, false);
                    await this.base.delete(relPath);
                } else {
                    if (local===undefined || hashOf(remote)!==hashOf(local)) {
                        await this.replaceLocal(relPath, local, remote, false);
                    }
                    await this.base.set(relPath, remote);
                }
            }
            this.conflictFiles.delete(relPath);
            this.log(`[resolved: keep ${keep}] "${relPath}"`);
        });
    }

    /**
     * Reports that a file changed, appeared or disappeared on one side.
     * The file is synced once it stayed quiet for `settleMs`, so a write in several steps
     * (or through a temporary file) is seen as one change.
     */
    notify(relPath: string, changedSide: 'local' | 'remote') {
        if (this.disposed || this.skip(relPath)) { return; }
        const key = `${changedSide}:${relPath}`;
        const timer = this.timers.get(key);
        if (timer!==undefined) { clearTimeout(timer); }
        this.timers.set(key, setTimeout(() => {
            this.timers.delete(key);
            this.enqueue(relPath, () => this.syncPath(relPath, changedSide))
                .catch(error => this.options.onError?.(relPath, error));
        }, this.settleMs));
    }

    /** Syncs a changed path: a file, or the known files of a folder that was removed. */
    private async syncPath(relPath: string, changedSide: 'local' | 'remote') {
        const inside = (await this.base.paths()).filter(file => file.startsWith(relPath + '/'));
        if (inside.length===0) {
            await this.syncFile(relPath, false, changedSide);
            return;
        }
        const side = changedSide==='local' ? this.local : this.remote;
        const other = changedSide==='local' ? this.remote : this.local;
        for (const file of inside) {
            try {
                await this.enqueue(file, () => this.syncFile(file, false, changedSide));
            } catch (error) {
                this.options.onError?.(file, error);
            }
        }
        // the folder was removed on one side: remove what is left of it on the other, if empty
        if ((await side.list(file => !(relPath + '/').startsWith(file + '/') && !file.startsWith(relPath + '/'))).length===0) {
            const folders = [...new Set(inside.map(file => path.posix.dirname(file)))]
                .filter(folder => folder===relPath || folder.startsWith(relPath + '/'))
                .sort((a, b) => b.length - a.length);
            for (const folder of [...folders, relPath]) {
                await other.removeDirIfEmpty(folder);
            }
        }
    }
}
