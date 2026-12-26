/* eslint-disable @typescript-eslint/naming-convention -- mirrors the 'vscode' export names */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Module = require('module');

/** Stands in for anything else: callable, constructible, and every member is one again. */
function stub(): any {
    const f: any = function () { return stub(); };
    return new Proxy(f, {
        get(target, key) {
            if (key === 'then') { return undefined; }
            if (!(key in target)) { target[key] = stub(); }
            return target[key];
        },
        construct() { return stub(); },
    });
}
const withStubs = (target: any): any => new Proxy(target, {
    get: (t, key) => (key in t ? t[key] : stub()),
});

class Uri {
    constructor(public readonly scheme: string, public readonly path: string) {}
    get fsPath() { return this.path; }
    toString() { return `${this.scheme}://${this.path}`; }
    static file(p: string) { return new Uri('file', p); }
    static joinPath(base: Uri, ...parts: string[]) { return new Uri(base.scheme, path.posix.join(base.path, ...parts)); }
}

class FileSystemError extends Error {
    constructor(message: string, public readonly code: string) { super(message); }
    static FileNotFound(message?: any) { return new FileSystemError(String(message), 'FileNotFound'); }
}

const REMOTE = 'overleaf-workshop';
const PROJECT = '/project';

/** One extension-host world: a real local folder, a project held in memory, and the UI. */
function world() {
    const w = {
        /** project files by path inside the project, e.g. '/main.tex' */
        remoteFiles: new Map<string, Uint8Array>(),
        remoteWrites: [] as string[],
        warnings: [] as string[],
        /** the button "pressed" on the next warning or information message */
        answer: undefined as string | undefined,
    };
    const inProject = (uri: Uri) => uri.path.slice(PROJECT.length) || '/';
    const remoteFolders = () => {
        const folders = new Set<string>(['/']);
        for (const file of w.remoteFiles.keys()) {
            const parts = file.split('/').slice(1, -1);
            parts.forEach((_part, i) => folders.add('/' + parts.slice(0, i+1).join('/')));
        }
        return folders;
    };
    const vfs = {
        stat: async (uri: Uri) => {
            if (uri.scheme===REMOTE) {
                const p = inProject(uri).replace(/(.)\/$/, '$1');
                if (w.remoteFiles.has(p)) { return { type: 1 }; }
                if (remoteFolders().has(p)) { return { type: 2 }; }
                throw FileSystemError.FileNotFound(uri);
            }
            try {
                return { type: fs.statSync(uri.path).isDirectory() ? 2 : 1 };
            } catch {
                throw FileSystemError.FileNotFound(uri);
            }
        },
        readFile: async (uri: Uri) => {
            if (uri.scheme===REMOTE) {
                const content = w.remoteFiles.get(inProject(uri));
                if (content===undefined) { throw FileSystemError.FileNotFound(uri); }
                return content;
            }
            try {
                return new Uint8Array(fs.readFileSync(uri.path));
            } catch {
                throw FileSystemError.FileNotFound(uri);
            }
        },
        writeFile: async (uri: Uri, content: Uint8Array) => {
            if (uri.scheme===REMOTE) {
                w.remoteWrites.push(inProject(uri));
                w.remoteFiles.set(inProject(uri), content);
            } else {
                fs.mkdirSync(path.dirname(uri.path), {recursive: true});
                fs.writeFileSync(uri.path, content);
            }
        },
        readDirectory: async (uri: Uri) => {
            if (uri.scheme!==REMOTE) {
                return fs.readdirSync(uri.path, {withFileTypes: true}).map(e => [e.name, e.isDirectory() ? 2 : 1]);
            }
            const folder = inProject(uri).replace(/\/?$/, '/');
            const items = new Map<string, number>();
            for (const file of w.remoteFiles.keys()) {
                if (!file.startsWith(folder)) { continue; }
                const rest = file.slice(folder.length).split('/');
                items.set(rest[0], rest.length===1 ? 1 : 2);
            }
            return [...items.entries()];
        },
        createDirectory: async (uri: Uri) => {
            if (uri.scheme!==REMOTE) { fs.mkdirSync(uri.path, {recursive: true}); }
        },
        delete: async (uri: Uri) => {
            if (uri.scheme===REMOTE) {
                w.remoteFiles.delete(inProject(uri));
            } else {
                fs.rmSync(uri.path, {recursive: true, force: true});
            }
        },
    };
    const message = async (text: string) => { w.warnings.push(text); return w.answer; };
    const mock = withStubs({
        Uri,
        FileSystemError,
        Disposable: class { constructor(private readonly f?: () => void) {} dispose() { this.f?.(); } },
        EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
        TreeItem: class {},
        ThemeIcon: class { constructor(public id: string) {} },
        RelativePattern: class { constructor(public base: any, public pattern: string) {} },
        FileType: { File: 1, Directory: 2 },
        ProgressLocation: { Notification: 15 },
        l10n: { t: (text: string, args?: any) => text.replace(/\{(\w+)\}/g, (_m, k) => String(args?.[k])) },
        window: withStubs({
            withProgress: (_options: any, task: any) => task({ report() {} }, { isCancellationRequested: false, onCancellationRequested() {} }),
            showWarningMessage: message,
            showInformationMessage: message,
            showErrorMessage: async () => undefined,
        }),
        workspace: withStubs({
            fs: vfs,
            getConfiguration: () => ({ get: (_key: string, value: any) => value }),
            createFileSystemWatcher: () => {
                const on = () => () => ({ dispose() {} });
                return { onDidChange: on(), onDidCreate: on(), onDidDelete: on(), dispose() {} };
            },
            onDidSaveTextDocument: () => ({ dispose() {} }),
            textDocuments: [],
        }),
    });
    return { w, mock };
}

function load(mock: any) {
    const moduleAny = Module as any;
    const originalLoad = moduleAny._load;
    moduleAny._load = function (request: string, ...rest: any[]) {
        return request === 'vscode' ? mock : originalLoad.call(this, request, ...rest);
    };
    try {
        for (const key of Object.keys(require.cache)) {
            if (key.includes(`${path.sep}out${path.sep}`) && !key.includes(`${path.sep}test${path.sep}`)) { delete require.cache[key]; }
        }
        return require('../scm/localReplicaSCM').LocalReplicaSCMProvider;
    } finally {
        moduleAny._load = originalLoad;
    }
}

const text = (content: string) => new TextEncoder().encode(content);
const settle = async () => { for (let i = 0; i < 50; i++) { await new Promise(resolve => setImmediate(resolve)); } };

describe('LocalReplicaSCMProvider across a window reload', () => {
    let folder: string;
    let w: ReturnType<typeof world>['w'];
    let LocalReplicaSCMProvider: any;

    /** What a window load does: a new provider for the same folder and project. */
    async function openWindow() {
        const origin = new Uri(REMOTE, PROJECT);
        const scm = new LocalReplicaSCMProvider({
            origin, serverName: 'www.overleaf.com', projectName: 'project',
            pathToUri: (...parts: string[]) => Uri.joinPath(origin, ...parts),
            getProjectSCMPersist: () => ({ settings: {} }),
            setProjectSCMPersist: () => {},
        }, Uri.file(folder));
        const triggers = await scm.triggers;
        await scm.firstSyncDone;
        await settle();
        return { close: () => triggers.forEach((trigger: any) => trigger.dispose()) };
    }
    const localFile = (name: string) => path.join(folder, name);
    const read = (name: string) => fs.readFileSync(localFile(name), 'utf-8');
    const remote = (name: string) => new TextDecoder().decode(w.remoteFiles.get(name));

    beforeEach(() => {
        folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'replica-reload-')));
        const created = world();
        w = created.w;
        LocalReplicaSCMProvider = load(created.mock);
        w.remoteFiles.set('/main.tex', text('first line\nsecond line\nthird line\n'));
        w.remoteFiles.set('/sections/intro.tex', text('intro\n'));
    });
    afterEach(() => fs.rmSync(folder, {recursive: true, force: true}));

    it('downloads the project into an empty folder', async () => {
        (await openWindow()).close();
        assert.strictEqual(read('main.tex'), 'first line\nsecond line\nthird line\n');
        assert.strictEqual(read('sections/intro.tex'), 'intro\n');
    });

    it('keeps a local edit made outside the editor, and sends it to the project', async () => {
        (await openWindow()).close();
        // an external tool edits the file; nothing reports the change to the extension
        fs.writeFileSync(localFile('main.tex'), 'first line\nsecond line, edited locally\nthird line\n');

        (await openWindow()).close();
        assert.strictEqual(read('main.tex'), 'first line\nsecond line, edited locally\nthird line\n', 'the local edit survives the reload');
        assert.strictEqual(remote('/main.tex'), 'first line\nsecond line, edited locally\nthird line\n', 'the local edit reaches the project');
    });

    it('still takes a change made in the project while the window was closed', async () => {
        (await openWindow()).close();
        w.remoteFiles.set('/main.tex', text('first line\nsecond line\nthird line, edited in the project\n'));

        (await openWindow()).close();
        assert.strictEqual(read('main.tex'), 'first line\nsecond line\nthird line, edited in the project\n');
    });

    it('never replaces differing local content in a folder that was not synced before', async () => {
        // a folder that already holds another version of a project file, and no sync history
        fs.writeFileSync(localFile('main.tex'), 'a local version nobody synced\n');

        (await openWindow()).close();
        assert.strictEqual(read('main.tex'), 'a local version nobody synced\n');
    });
});
