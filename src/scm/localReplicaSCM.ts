import * as vscode from 'vscode';
import * as fs from 'fs';
import { minimatch } from 'minimatch';
import { BaseSCM, CommitItem, SettingItem } from ".";
import { VirtualFileSystem, parseUri } from '../core/remoteFileSystemProvider';
import { LocalFolderSide, ReplicaSide, ReplicaSyncEngine, SyncReport } from './replicaSync';

const IGNORE_SETTING_KEY = 'ignore-patterns';

/**
 * A SCM which tracks exact the changes from the vfs.
 * It keeps no history versions.
 */
export class LocalReplicaSCMProvider extends BaseSCM {
    public static readonly label = vscode.l10n.t('Local Replica');

    public readonly iconPath: vscode.ThemeIcon = new vscode.ThemeIcon('folder-library');

    private engine?: ReplicaSyncEngine;
    private conflictNotice?: ReturnType<typeof setTimeout>;
    private logWrites: Promise<void> = Promise.resolve();
    /** Settles when the first full sync has ended, in whatever way. */
    public firstSyncDone: Promise<void> = Promise.resolve();
    private vfsWatcher?: vscode.FileSystemWatcher;
    private localWatcher?: vscode.FileSystemWatcher;
    private ignorePatterns: string[] = [
        '**/.*',
        '**/.*/**',
        '**/*.aux',
        '**/__latexindent*',
        '**/*.bbl',
        '**/*.bcf',
        '**/*.blg',
        '**/*.fdb_latexmk',
        '**/*.fls',
        '**/*.git',
        '**/*.lof',
        '**/*.log',
        '**/*.lot',
        '**/*.out',
        '**/*.run.xml',
        '**/*.synctex(busy)',
        '**/*.synctex.gz',
        '**/*.toc',
        '**/*.xdv',
        '**/main.pdf',
        '**/output.pdf',
    ];

    constructor(
        protected readonly vfs: VirtualFileSystem,
        public readonly baseUri: vscode.Uri,
    ) {
        super(vfs, baseUri);
    }

    private static sanitizeProjectFolderName(projectName: string): string {
        let sanitized = projectName;
        if (process.platform==='win32') {
            sanitized = projectName
                .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
                .replace(/[. ]+$/g, '');
            if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(sanitized)) {
                sanitized = `${sanitized}_`;
            }
        } else {
            sanitized = projectName.replace(/[\/\x00]/g, '_');
        }
        if (sanitized==='' || sanitized==='.' || sanitized==='..') {
            sanitized = 'untitled-project';
        }
        return sanitized;
    }

    public static async validateBaseUri(uri: string, projectName?: string): Promise<vscode.Uri> {
        try {
            let baseUri = vscode.Uri.file(uri);
            const folderName = projectName===undefined ? undefined : LocalReplicaSCMProvider.sanitizeProjectFolderName(projectName);
            // check if the path exists
            try {
                const stat = await vscode.workspace.fs.stat(baseUri);
                if (stat.type!==vscode.FileType.Directory) {
                    throw new Error('Not a folder');
                }
                // check if the project name is included in the path
                if (folderName!==undefined && !baseUri.path.endsWith(`/${folderName}`)) {
                    baseUri = vscode.Uri.joinPath(baseUri, folderName);
                }
            } catch {
                // keep the baseUri as is
            }
            // try to create the folder with `mkdirp` semantics
            await vscode.workspace.fs.createDirectory(baseUri);
            await vscode.workspace.fs.stat(baseUri);
            return baseUri;
        } catch (error) {
            vscode.window.showErrorMessage( vscode.l10n.t('Invalid Path. Please make sure the absolute path to a folder with read/write permissions is used.') );
            return Promise.reject(error);
        }
    }

    public static async pathToUri(path: string): Promise<vscode.Uri | undefined> {
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0].uri;
        if (workspaceRoot===undefined || workspaceRoot?.scheme!=='file') { return undefined; }

        const settingUri = vscode.Uri.joinPath(workspaceRoot, '.overleaf/settings.json');
        try {
            await vscode.workspace.fs.stat(settingUri);
            return vscode.Uri.joinPath(workspaceRoot, path);
        } catch (error) {
            return undefined;
        }
    }

    public static async uriToPath(uri: vscode.Uri): Promise<string | undefined> {
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0].uri;
        if (workspaceRoot===undefined || workspaceRoot?.scheme!=='file') { return undefined; }

        const settingUri = vscode.Uri.joinPath(workspaceRoot, '.overleaf/settings.json');
        try {
            await vscode.workspace.fs.stat(settingUri);
            return uri.path.slice(workspaceRoot.path.length);
        } catch (error) {
            return undefined;
        }
    }

    public static async readSettings(): Promise<any | undefined> {
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0].uri;
        if (vscode.workspace.workspaceFolders?.length!==1 || workspaceRoot?.scheme!=='file') { return undefined; }

        const settingUri = vscode.Uri.joinPath(workspaceRoot, '.overleaf/settings.json');
        try {
            await vscode.workspace.fs.stat(settingUri);
            const content = await vscode.workspace.fs.readFile(settingUri);
            return JSON.parse( new TextDecoder().decode(content) );
        } catch (error) {
            return undefined;
        }
    }

    private matchIgnorePatterns(path: string): boolean {
        const ignorePatterns = this.getSetting<string[]>(IGNORE_SETTING_KEY) || this.ignorePatterns;
        for (const pattern of ignorePatterns) {
            if (minimatch(path, pattern, {dot:true})) {
                return true;
            }
        }
        return false;
    }

    private isRemoteNotFound(error: any): boolean {
        return error?.code==='FileNotFound' || error?.code==='ENOENT'
            || /FileNotFound|EntryNotFound|ENOENT/.test(`${error?.name} ${error?.message}`);
    }

    /** The project on the server, as one side of the sync. */
    private get remoteSide(): ReplicaSide {
        const uriOf = (relPath: string) => this.vfs.pathToUri(relPath);
        const names = async (folder: string) => (await vscode.workspace.fs.readDirectory(uriOf(folder))).map(([name]) => name);
        return {
            list: async (skip) => {
                // breadth-first search for the files
                const files: string[] = [];
                const queue: string[] = ['/'];
                while (queue.length!==0) {
                    const nextRoot = queue.shift()!;
                    const items = await vscode.workspace.fs.readDirectory(uriOf(nextRoot));
                    for (const [name, type] of items) {
                        const relPath = nextRoot + name;
                        if (skip(relPath)) { continue; }
                        if (type===vscode.FileType.Directory) {
                            queue.push(relPath+'/');
                        } else {
                            files.push(relPath);
                        }
                    }
                }
                return files;
            },
            read: async (relPath) => {
                try {
                    return await vscode.workspace.fs.readFile(uriOf(relPath));
                } catch (error) {
                    if (this.isRemoteNotFound(error)) { return undefined; }
                    // A failed download must not be taken for a missing file: ask the folder.
                    const index = relPath.lastIndexOf('/');
                    let siblings: string[];
                    try {
                        siblings = await names(relPath.slice(0, index+1));
                    } catch (listError) {
                        if (this.isRemoteNotFound(listError)) { return undefined; }
                        throw error;
                    }
                    if (!siblings.includes(relPath.slice(index+1))) { return undefined; }
                    throw error;
                }
            },
            write: async (relPath, content) => {
                await vscode.workspace.fs.writeFile(uriOf(relPath), content);
            },
            remove: async (relPath) => {
                await vscode.workspace.fs.delete(uriOf(relPath), {recursive: false});
            },
            removeDirIfEmpty: async (relPath) => {
                try {
                    if ((await names(relPath + '/')).length===0) {
                        await vscode.workspace.fs.delete(uriOf(relPath), {recursive: true});
                    }
                } catch {
                    // not a folder, or already gone
                }
            },
        };
    }

    private createEngine(): ReplicaSyncEngine {
        return new ReplicaSyncEngine({
            local: new LocalFolderSide(this.baseUri.fsPath),
            remote: this.remoteSide,
            stateDir: vscode.Uri.joinPath(this.baseUri, '.overleaf').fsPath,
            isIgnored: relPath => this.matchIgnorePatterns(relPath),
            onConflict: () => this.scheduleConflictNotice(),
            onError: (relPath, error) => {
                this.log(`[failed] "${relPath}": ${String((error as Error)?.message ?? error)}`);
                this.updateStatus();
            },
            log: message => this.log(message),
        });
    }

    /** Keeps what the sync did in ".overleaf/sync.log", so a problem can be traced afterwards. */
    private log(message: string) {
        const line = `${new Date().toISOString()} ${message}`;
        console.log(line);
        const file = vscode.Uri.joinPath(this.baseUri, '.overleaf/sync.log').fsPath;
        this.logWrites = this.logWrites.then(async () => {
            const size = await fs.promises.stat(file).then(stat => stat.size, () => 0);
            if (size > 1024*1024) { await fs.promises.rename(file, file + '.old'); }
            await fs.promises.appendFile(file, line + '\n');
        }).catch(() => {});
    }

    private updateStatus() {
        const count = this.engine?.conflicts.length ?? 0;
        this.status = count===0 ? {status: 'idle', message: ''}
            : {status: 'need-attention', message: vscode.l10n.t('{count} sync conflicts', {count})};
    }

    private listOf(files: string[]): string {
        return files.slice(0, 5).join(', ') + (files.length>5 ? ', ...' : '');
    }

    /**
     * Sync every file of both sides.
     * Resolves to `undefined` when cancelled.
     */
    private async syncAll(): Promise<SyncReport|undefined> {
        const engine = this.engine;
        if (engine===undefined) { return undefined; }
        const report = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t('Sync Files'),
            cancellable: true,
        }, async (progress, token) => {
            return await engine.syncAll({
                isCancelled: () => token.isCancellationRequested,
                onProgress: (relPath, _index, total) => progress.report({increment: 100/total, message: relPath}),
            });
        });
        this.updateStatus();
        if (report.cancelled) { return undefined; }

        // the questions below wait for the user, so they do not hold back the sync
        this.reportFailures(report.failed);
        if (report.conflicts.length!==0) { this.showConflicts(); }
        if (report.heldUploads.length!==0) { this.askUploads(engine, report.heldUploads); }
        if (report.heldDeletes.length!==0) { this.askDeletes(engine, report.heldDeletes); }
        return report;
    }

    private reportFailures(failed: {path: string, error: string}[]) {
        if (failed.length===0) { return; }
        failed.forEach(({path, error}) => this.log(`[failed] "${path}": ${error}`));
        vscode.window.showWarningMessage( vscode.l10n.t('{count} files could not be synced and keep their local content: {files} ({error})', {count: failed.length, files: this.listOf(failed.map(f => f.path)), error: failed[0].error}) );
    }

    private async askUploads(engine: ReplicaSyncEngine, files: string[]) {
        const upload = vscode.l10n.t('Upload'), ignore = vscode.l10n.t('Never Sync Them');
        const choice = await vscode.window.showInformationMessage(
            vscode.l10n.t('{count} files in "{path}" are not in the project: {files}. Upload them?', {count: files.length, path: this.baseUri.fsPath, files: this.listOf(files)}),
            upload, ignore, vscode.l10n.t('Not Now'),
        );
        if (choice===upload) {
            this.reportFailures( await engine.upload(files) );
        } else if (choice===ignore) {
            const patterns = this.getSetting<string[]>(IGNORE_SETTING_KEY) || this.ignorePatterns;
            await this.setSetting(IGNORE_SETTING_KEY, [...new Set([...patterns, ...files])]);
        }
    }

    private async askDeletes(engine: ReplicaSyncEngine, files: string[]) {
        const remove = vscode.l10n.t('Delete in Project'), restore = vscode.l10n.t('Restore Here');
        const choice = await vscode.window.showWarningMessage(
            vscode.l10n.t('{count} files were removed from "{path}" while it was not connected: {files}. Delete them in the project too, or restore them here?', {count: files.length, path: this.baseUri.fsPath, files: this.listOf(files)}),
            remove, restore,
        );
        if (choice===remove) {
            this.reportFailures( await engine.deleteRemote(files) );
        } else if (choice===restore) {
            this.reportFailures( await engine.restoreLocal(files) );
        }
    }

    private scheduleConflictNotice() {
        this.updateStatus();
        if (this.conflictNotice!==undefined) { return; }
        this.conflictNotice = setTimeout(() => {
            this.conflictNotice = undefined;
            this.showConflicts();
        }, 1000);
    }

    private async resolveConflicts(files: string[], keep: 'local'|'remote') {
        const failed: {path: string, error: string}[] = [];
        for (const relPath of files) {
            try {
                await this.engine?.resolveConflict(relPath, keep);
            } catch (error) {
                failed.push({path: relPath, error: String((error as Error)?.message ?? error)});
            }
        }
        this.updateStatus();
        this.reportFailures(failed);
    }

    /** Tell the user which files changed on both sides, and let them choose a version. */
    private async showConflicts() {
        const engine = this.engine;
        const files = engine?.conflicts ?? [];
        if (engine===undefined || files.length===0) { return; }
        if (this.conflictNotice!==undefined) {
            clearTimeout(this.conflictNotice);
            this.conflictNotice = undefined;
        }

        const keepLocal = vscode.l10n.t('Keep Local'), keepRemote = vscode.l10n.t('Keep Project Version'), review = vscode.l10n.t('Review ...');
        const choice = await vscode.window.showWarningMessage(
            vscode.l10n.t('{count} files differ between "{path}" and the project, and neither side was changed: {files}. Copies of both versions are in "{dir}".', {count: files.length, path: this.baseUri.fsPath, files: this.listOf(files), dir: engine.conflictDir}),
            keepLocal, keepRemote, review,
        );
        if (choice===keepLocal) {
            await this.resolveConflicts(files, 'local');
        } else if (choice===keepRemote) {
            await this.resolveConflicts(files, 'remote');
        } else if (choice===review) {
            const relPath = files.length===1 ? files[0] : await vscode.window.showQuickPick(files, {
                placeHolder: vscode.l10n.t('Select a file to compare'),
                ignoreFocusOut: true,
            });
            if (relPath===undefined) { return; }
            await vscode.commands.executeCommand('vscode.diff',
                this.vfs.pathToUri(relPath),
                vscode.Uri.joinPath(this.baseUri, relPath),
                `${relPath} (${vscode.l10n.t('Project')} ↔ ${vscode.l10n.t('Local')})`,
            );
            const keep = await vscode.window.showQuickPick([keepLocal, keepRemote, vscode.l10n.t('Decide Later')], {
                placeHolder: relPath,
                ignoreFocusOut: true,
            });
            if (keep===keepLocal) {
                await this.resolveConflicts([relPath], 'local');
            } else if (keep===keepRemote) {
                await this.resolveConflicts([relPath], 'remote');
            }
            if (engine.conflicts.length!==0) { this.showConflicts(); }
        }
    }

    private async isDirectory(uri: vscode.Uri): Promise<boolean> {
        try {
            return (await vscode.workspace.fs.stat(uri)).type===vscode.FileType.Directory;
        } catch {
            return false;
        }
    }

    private async syncFromVFS(vfsUri: vscode.Uri, type: 'update'|'delete') {
        const {pathParts} = parseUri(vfsUri);
        pathParts.at(-1)==='' && pathParts.pop(); // remove the last empty string
        const relPath = ('/' + pathParts.join('/'));
        if (type==='update' && await this.isDirectory(vfsUri)) {
            if (!this.matchIgnorePatterns(relPath)) {
                await vscode.workspace.fs.createDirectory( vscode.Uri.joinPath(this.baseUri, relPath) );
            }
            return;
        }
        this.engine?.notify(relPath, 'remote');
    }

    private async syncToVFS(localUri: vscode.Uri, type: 'update'|'delete') {
        // get relative path to baseUri
        const basePath = this.baseUri.path;
        const relPath = localUri.path.slice(basePath.length);
        if (type==='update' && await this.isDirectory(localUri)) {
            if (!this.matchIgnorePatterns(relPath) && relPath!=='/.overleaf' && !relPath.startsWith('/.overleaf/') && !await this.engine?.isNested(relPath)) {
                try {
                    await vscode.workspace.fs.createDirectory( this.vfs.pathToUri(relPath) );
                } catch (error) {
                    console.error(error);
                }
            }
            return;
        }
        this.engine?.notify(relPath, 'local');
    }

    /**
     * Push a saved document to the VFS.
     * Only fires for explicit user saves in the editor, not for external
     * file modifications (git, compilation tools, etc.).
     * This is the general fix for issues #299 and #323.
     */
    private onDocumentSaved(doc: vscode.TextDocument) {
        const docUri = doc.uri;
        // Only sync files within our baseUri (ensure path separator boundary)
        const basePath = this.baseUri.path.endsWith('/') ? this.baseUri.path : this.baseUri.path + '/';
        if (!docUri.path.startsWith(basePath)) { return; }
        this.syncToVFS(docUri, 'update');
    }

    private async initWatch() {
        // write ".overleaf/settings.json" if not exist
        const settingUri = vscode.Uri.joinPath(this.baseUri, '.overleaf/settings.json');
        try {
            await vscode.workspace.fs.stat(settingUri);
        } catch (error) {
            await vscode.workspace.fs.writeFile(settingUri, Buffer.from(
                JSON.stringify({
                    'uri': this.vfs.origin.toString(),
                    'serverName': this.vfs.serverName,
                    'enableCompileNPreview': false,
                    'projectName': this.vfs.projectName,
                }, null, 4)
            ));
        }

        this.engine?.dispose();
        const engine = this.engine = this.createEngine();
        this.vfsWatcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern( this.vfs.origin, '**/*' )
        );
        this.localWatcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern( this.baseUri.path, '**/*' )
        );

        const syncOnFileChange = vscode.workspace
            .getConfiguration('overleaf-workshop.localReplica.syncOnFileChange')
            .get<boolean>('enabled', false);

        // By default, only explicit editor saves push file modifications. Users who
        // rely on external tools can opt into file-system change events instead.
        // Keep these listeners mutually exclusive so an editor save is not pushed twice.
        // Modifications that were not pushed are picked up by the next full sync.
        const localChangeListener = syncOnFileChange
            ? this.localWatcher.onDidChange(async uri => await this.syncToVFS(uri, 'update'))
            : vscode.workspace.onDidSaveTextDocument(doc => this.onDocumentSaved(doc));

        const listeners = [
            // sync from vfs to local
            this.vfsWatcher.onDidChange(async uri => await this.syncFromVFS(uri, 'update')),
            this.vfsWatcher.onDidCreate(async uri => await this.syncFromVFS(uri, 'update')),
            this.vfsWatcher.onDidDelete(async uri => await this.syncFromVFS(uri, 'delete')),
            // sync from local to vfs: file updates use the configured listener above;
            // file creation and deletion still always use the file-system watcher
            localChangeListener,
            this.localWatcher.onDidCreate(async uri => await this.syncToVFS(uri, 'update')),
            this.localWatcher.onDidDelete(async uri => await this.syncToVFS(uri, 'delete')),
            new vscode.Disposable(() => engine.dispose()),
        ];

        // The first sync runs in the background. The listeners above are already active,
        // so changes on either side keep syncing when it fails or is cancelled.
        this.firstSyncDone = this.firstSync();
        return listeners;
    }

    private async firstSync() {
        const retry = vscode.l10n.t('Retry');
        let message: string | undefined;
        try {
            if (!await this.syncAll()) {
                message = vscode.l10n.t('The first sync of "{path}" was cancelled. Only changes made from now on are synced.', {path: this.baseUri.fsPath});
            }
        } catch (error) {
            console.error('Local Replica: the first sync failed.', error);
            this.log(`[sync] failed: ${String((error as Error)?.message ?? error)}`);
            message = vscode.l10n.t('The first sync of "{path}" failed: {error}. Only changes made from now on are synced.', {path: this.baseUri.fsPath, error: String((error as Error)?.message ?? error)});
        }
        if (message!==undefined) {
            // the answer may never come, so the first sync counts as done before it
            vscode.window.showWarningMessage(message, retry).then(choice => {
                if (choice===retry) { this.firstSync(); }
            });
        }
    }

    writeFile(relPath: string, content: Uint8Array): Thenable<void> {
        const uri = vscode.Uri.joinPath(this.baseUri, relPath);
        return vscode.workspace.fs.writeFile(uri, content);
    }

    readFile(relPath: string): Thenable<Uint8Array|undefined> {
        const uri = vscode.Uri.joinPath(this.baseUri, relPath);
        return new Promise(async (resolve, reject) => {
            try {
                const content = await vscode.workspace.fs.readFile(uri);
                resolve(content);
            } catch (error) {
                resolve(undefined);
            }
        });
    }

    get triggers(): Promise<vscode.Disposable[]> {
        return this.initWatch().then((watches) => {
            if (this.vfsWatcher!==undefined && this.localWatcher!==undefined) {
                return [
                    this.vfsWatcher,
                    this.localWatcher,
                    ...watches,
                ];
            } else {
                return [];
            }
        });
    }

    public static get baseUriInputBox(): vscode.QuickPick<vscode.QuickPickItem> {
        const sep = require('path').sep;
        const inputBox = vscode.window.createQuickPick();
        inputBox.placeholder = vscode.l10n.t('e.g., /home/user/empty/local/folder');
        inputBox.value = require('os').homedir()+sep;
        // enable auto-complete
        inputBox.onDidChangeValue(async value => {
            try {
                // remove the last part of the path
                inputBox.busy = true;
                const path = value.split(sep).slice(0, -1).join(sep);
                const items = await vscode.workspace.fs.readDirectory( vscode.Uri.file(path) );
                const subDirs = items.filter( ([name, type]) => type===vscode.FileType.Directory )
                                    .filter( ([name, type]) => `${path}${sep}${name}`.startsWith(value) );
                inputBox.busy = false;
                // update the sub-directories
                if (subDirs.length!==0) {
                    const candidates = subDirs.map(([name, type]) => ({label:name, alwaysShow:true, picked:false}));
                    if (path!=='') {
                        candidates.unshift({label:'..', alwaysShow:true, picked:false});
                    }
                    inputBox.items = candidates;
                }
            }
            finally {
                inputBox.activeItems = [];
            }
        });
        inputBox.onDidAccept(() => {
            if (inputBox.activeItems.length!==0) {
                const selected = inputBox.selectedItems[0];
                const path = inputBox.value.split(sep).slice(0, -1).join(sep);
                inputBox.value = selected.label==='..'? path : `${path}${sep}${selected.label}${sep}`;
            }
        });
        return inputBox;
    }

    get settingItems(): SettingItem[] {
        const conflictCount = this.engine?.conflicts.length ?? 0;
        const conflictItems: SettingItem[] = conflictCount===0 ? [] : [{
            label: vscode.l10n.t('Resolve sync conflicts ({count}) ...', {count: conflictCount}),
            callback: async () => { await this.showConflicts(); },
        }];
        return [
            ...conflictItems,
            // sync both sides, including local changes that were not made in the editor
            {
                label: vscode.l10n.t('Sync all files now'),
                callback: async () => { await this.firstSync(); },
            },
            // configure ignore patterns
            {
                label: vscode.l10n.t('Configure sync ignore patterns ...'),
                callback: async () => {
                    const ignorePatterns = (this.getSetting<string[]>(IGNORE_SETTING_KEY) || this.ignorePatterns).sort();
                    const quickPick = vscode.window.createQuickPick();
                    quickPick.ignoreFocusOut = true;
                    quickPick.title = vscode.l10n.t('Press Enter to add a new pattern, or click the trash icon to remove a pattern.');
                    quickPick.items = ignorePatterns.map(pattern => ({
                        label: pattern,
                        buttons: [{iconPath: new vscode.ThemeIcon('trash')}],
                    }));
                    // remove pattern when click the trash icon
                    quickPick.onDidTriggerItemButton(async ({item}) => {
                        const index = ignorePatterns.indexOf(item.label);
                        ignorePatterns.splice(index, 1);
                        await this.setSetting(IGNORE_SETTING_KEY, ignorePatterns);
                        quickPick.items = ignorePatterns.map(pattern => ({
                            label: pattern,
                            buttons: [{iconPath: new vscode.ThemeIcon('trash')}],
                        }));
                    });
                    // add new pattern when not exist
                    quickPick.onDidAccept(async () => {
                        if (quickPick.selectedItems.length===0) {
                            const pattern = quickPick.value;
                            if (pattern!=='') {
                                ignorePatterns.push(pattern);
                                await this.setSetting(IGNORE_SETTING_KEY, ignorePatterns);
                                quickPick.items = ignorePatterns.map(pattern => ({
                                    label: pattern,
                                    buttons: [{iconPath: new vscode.ThemeIcon('trash')}],
                                }));
                                quickPick.value = '';
                            }
                        }
                    });
                    // show the quick pick
                    quickPick.show();
                },
            },
        ];
    }

    list(): Iterable<CommitItem> { return []; }
    async apply(commitItem: CommitItem): Promise<void> { return Promise.resolve(); }
    syncFromSCM(commits: Iterable<CommitItem>): Promise<void> { return Promise.resolve(); }
}
