/* eslint-disable @typescript-eslint/naming-convention -- object keys are file paths */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    BaseStore, LocalFolderSide, ReplicaSide, ReplicaSyncEngine, ReplicaSyncOptions, decide, hashOf,
} from '../scm/replicaSync';

const bytes = (text: string) => new TextEncoder().encode(text);
const str = (content: Uint8Array) => new TextDecoder().decode(content);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The remote project, in memory. */
class FakeRemote implements ReplicaSide {
    readonly files = new Map<string, Uint8Array>();
    writes: string[] = [];
    removes: string[] = [];
    readonly failing = new Set<string>();
    readonly swallowed = new Set<string>();
    transform?: (content: Uint8Array) => Uint8Array;

    failRead(...paths: string[]) { paths.forEach(p => this.failing.add(p)); }
    swallowWrite(...paths: string[]) { paths.forEach(p => this.swallowed.add(p)); }
    transformWrite(fn: (content: Uint8Array) => Uint8Array) { this.transform = fn; }

    set(relPath: string, text: string) { this.files.set(relPath, bytes(text)); }
    text(relPath: string) {
        const content = this.files.get(relPath);
        return content && str(content);
    }

    async list(skip: (relPath: string) => boolean) {
        return [...this.files.keys()].filter(file => {
            const parts = file.split('/');
            return !parts.slice(1).some((_, i) => skip(parts.slice(0, i + 2).join('/')));
        });
    }
    async read(relPath: string) {
        if (this.failing.has(relPath)) { throw new Error('download failed'); }
        const content = this.files.get(relPath);
        return content && new Uint8Array(content);
    }
    async write(relPath: string, content: Uint8Array) {
        this.writes.push(relPath);
        if (this.swallowed.has(relPath)) { return; }
        this.files.set(relPath, new Uint8Array(this.transform ? this.transform(content) : content));
    }
    async remove(relPath: string) {
        this.removes.push(relPath);
        this.files.delete(relPath);
    }
    async removeDirIfEmpty(_relPath: string) {}
}

let dir: string;
let stateDir: string;
let remote: FakeRemote;
let engines: ReplicaSyncEngine[];

function setup() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replica-'));
    stateDir = path.join(dir, '.overleaf');
    remote = new FakeRemote();
    engines = [];
}

async function teardown() {
    for (const engine of engines) {
        engine.dispose();
        await engine.idle();
    }
    fs.rmSync(dir, {recursive: true, force: true});
}

function newEngine(options: Partial<ReplicaSyncOptions> = {}) {
    const engine = new ReplicaSyncEngine({
        local: new LocalFolderSide(dir), remote, stateDir, isIgnored: () => false, settleMs: 20, retryDelayMs: 0, ...options,
    });
    engines.push(engine);
    return engine;
}

/** A window reload: nothing but the disk and the remote survives. */
function reload(engine: ReplicaSyncEngine) {
    engine.dispose();
    return newEngine();
}

const abs = (relPath: string) => path.join(dir, ...relPath.split('/'));
const exists = (relPath: string) => fs.existsSync(abs(relPath));
const readLocal = (relPath: string) => fs.readFileSync(abs(relPath), 'utf-8');
function writeLocal(relPath: string, content: string | Uint8Array) {
    fs.mkdirSync(path.dirname(abs(relPath)), {recursive: true});
    fs.writeFileSync(abs(relPath), content);
}

/** Contents of every file below `folder`. */
function contentsUnder(folder: string): string[] {
    if (!fs.existsSync(folder)) { return []; }
    return fs.readdirSync(folder, {withFileTypes: true}).flatMap(entry => {
        const child = path.join(folder, entry.name);
        return entry.isDirectory() ? contentsUnder(child) : [fs.readFileSync(child, 'utf-8')];
    });
}
const backups = () => contentsUnder(path.join(stateDir, 'backups'));

/** Puts the same files on both sides and syncs them, so that they have a base. */
async function synced(files: {[relPath: string]: string}) {
    for (const [relPath, text] of Object.entries(files)) {
        writeLocal(relPath, text);
        remote.set(relPath, text);
    }
    const engine = newEngine();
    await engine.syncAll();
    remote.writes = [];
    remote.removes = [];
    return engine;
}

const LINES = 'first line of the file\nsecond line stays\nthird line stays\nfourth line stays\n'
    + 'fifth line stays\nsixth line stays\nlast line of the file\n';

describe('replicaSync decide()', () => {
    const rows: [string, [string?, string?, string?], string][] = [
        ['L==R==B -> none', ['a', 'a', 'a'], 'none'],
        ['L==R, B differs -> set-base', ['a', 'b', 'b'], 'set-base'],
        ['L==R, B absent -> set-base', [undefined, 'b', 'b'], 'set-base'],
        ['L==B, R!=B -> pull', ['a', 'a', 'b'], 'pull'],
        ['R==B, L!=B -> push', ['a', 'b', 'a'], 'push'],
        ['all differ -> merge', ['a', 'b', 'c'], 'merge'],
        ['B absent, L!=R -> conflict', [undefined, 'b', 'c'], 'conflict'],
        ['L and R absent, B present -> forget-base', ['a', undefined, undefined], 'forget-base'],
        ['only R, no B -> pull', [undefined, undefined, 'b'], 'pull'],
        ['only R, R==B -> delete-remote', ['a', undefined, 'a'], 'delete-remote'],
        ['only R, R!=B -> pull', ['a', undefined, 'b'], 'pull'],
        ['only L, no B -> upload', [undefined, 'b', undefined], 'upload'],
        ['only L, L==B -> delete-local', ['a', 'a', undefined], 'delete-local'],
        ['only L, L!=B -> conflict', ['a', 'b', undefined], 'conflict'],
    ];
    for (const [name, [base, local, remoteHash], expected] of rows) {
        it(name, () => assert.strictEqual(decide(base, local, remoteHash), expected));
    }
});

describe('replicaSync syncAll', () => {
    beforeEach(setup);
    afterEach(teardown);

    it('1: L==R records the base, writes nothing', async () => {
        writeLocal('/a.tex', 'same\n');
        remote.set('/a.tex', 'same\n');
        const engine = newEngine();
        await engine.syncAll();
        assert.strictEqual(await engine.base.hash('/a.tex'), hashOf(bytes('same\n')));
        assert.deepStrictEqual(remote.writes, []);
        assert.strictEqual(readLocal('/a.tex'), 'same\n');
    });

    it('2: KEY: a local edit survives a reload and reaches the remote', async () => {
        const first = await synced({'/a.tex': 'original\n'});
        first.dispose();
        writeLocal('/a.tex', 'my local edit\n');
        await newEngine().syncAll();
        assert.strictEqual(readLocal('/a.tex'), 'my local edit\n');
        assert.strictEqual(remote.text('/a.tex'), 'my local edit\n');
    });

    it('3: a remote edit after a reload is pulled, the old content is backed up', async () => {
        const first = await synced({'/a.tex': 'original\n'});
        remote.set('/a.tex', 'remote edit\n');
        await reload(first).syncAll();
        assert.strictEqual(readLocal('/a.tex'), 'remote edit\n');
        assert.ok(backups().includes('original\n'));
    });

    it('4: edits of different lines are merged on both sides, with a backup', async () => {
        const first = await synced({'/a.tex': LINES});
        const mine = LINES.replace('first line', 'LOCAL line');
        writeLocal('/a.tex', mine);
        remote.set('/a.tex', LINES.replace('last line', 'REMOTE line'));
        await reload(first).syncAll();
        const expected = mine.replace('last line', 'REMOTE line');
        assert.strictEqual(readLocal('/a.tex'), expected);
        assert.strictEqual(remote.text('/a.tex'), expected);
        assert.ok(backups().includes(mine));
    });

    it('5: edits of the same line are a conflict, neither side changes', async () => {
        const first = await synced({'/a.tex': 'alpha beta gamma delta\n'});
        const mine = 'we rewrote this sentence completely here\n';
        const theirs = 'THE SERVER HAS ANOTHER VERSION OF IT\n';
        writeLocal('/a.tex', mine);
        remote.set('/a.tex', theirs);
        const engine = reload(first);
        const report = await engine.syncAll();
        assert.deepStrictEqual(report.conflicts, ['/a.tex']);
        assert.strictEqual(readLocal('/a.tex'), mine);
        assert.strictEqual(remote.text('/a.tex'), theirs);
        assert.strictEqual(fs.readFileSync(path.join(engine.conflictDir, 'a.tex.local'), 'utf-8'), mine);
        assert.strictEqual(fs.readFileSync(path.join(engine.conflictDir, 'a.tex.remote'), 'utf-8'), theirs);
    });

    it('5b: two different values written at the same place are a conflict', async () => {
        const line = (value: string) => `We obtain an accuracy of ${value} on the test set.\n`;
        const first = await synced({'/a.tex': line('91.2')});
        writeLocal('/a.tex', line('93.5'));
        remote.set('/a.tex', line('89.7'));
        const report = await reload(first).syncAll();
        assert.strictEqual(readLocal('/a.tex'), line('93.5'));
        assert.strictEqual(remote.text('/a.tex'), line('89.7'));
        assert.deepStrictEqual(report.conflicts, ['/a.tex']);
    });

    it('6: no base and different content is a conflict, neither side changes', async () => {
        writeLocal('/a.tex', 'mine\n');
        remote.set('/a.tex', 'theirs\n');
        const report = await newEngine().syncAll();
        assert.deepStrictEqual(report.conflicts, ['/a.tex']);
        assert.strictEqual(readLocal('/a.tex'), 'mine\n');
        assert.strictEqual(remote.text('/a.tex'), 'theirs\n');
        assert.deepStrictEqual(remote.writes, []);
    });

    it('7: binary content changed on both sides is a conflict, neither side changes', async () => {
        const first = await synced({'/a.bin': 'x\0base'});
        writeLocal('/a.bin', 'x\0local');
        remote.set('/a.bin', 'x\0remote');
        const report = await reload(first).syncAll();
        assert.deepStrictEqual(report.conflicts, ['/a.bin']);
        assert.strictEqual(readLocal('/a.bin'), 'x\0local');
        assert.strictEqual(remote.text('/a.bin'), 'x\0remote');
        assert.deepStrictEqual(remote.writes, []);
    });

    it('8: a new local file is held until upload() is called', async () => {
        writeLocal('/new.tex', 'new\n');
        const engine = newEngine();
        const report = await engine.syncAll();
        assert.deepStrictEqual(report.heldUploads, ['/new.tex']);
        assert.deepStrictEqual(remote.writes, []);
        assert.deepStrictEqual(await engine.upload(report.heldUploads), []);
        assert.strictEqual(remote.text('/new.tex'), 'new\n');
    });

    it('9: a remote removal deletes an unchanged local file, with a backup', async () => {
        const first = await synced({'/a.tex': 'original\n'});
        remote.files.delete('/a.tex');
        await reload(first).syncAll();
        assert.ok(!exists('/a.tex'));
        assert.ok(backups().includes('original\n'));
    });

    it('10: a remote removal of a locally edited file is a conflict, the file stays', async () => {
        const first = await synced({'/a.tex': 'original\n'});
        remote.files.delete('/a.tex');
        writeLocal('/a.tex', 'edited\n');
        const report = await reload(first).syncAll();
        assert.deepStrictEqual(report.conflicts, ['/a.tex']);
        assert.strictEqual(readLocal('/a.tex'), 'edited\n');
        assert.ok(!remote.files.has('/a.tex'));
    });

    it('11a: a local removal is held until deleteRemote()', async () => {
        const first = await synced({'/a.tex': 'original\n'});
        fs.rmSync(abs('/a.tex'));
        const engine = reload(first);
        const report = await engine.syncAll();
        assert.deepStrictEqual(report.heldDeletes, ['/a.tex']);
        assert.deepStrictEqual(remote.removes, []);
        assert.deepStrictEqual(await engine.deleteRemote(report.heldDeletes), []);
        assert.ok(!remote.files.has('/a.tex'));
    });

    it('11b: restoreLocal() brings a held deletion back', async () => {
        const first = await synced({'/a.tex': 'original\n'});
        fs.rmSync(abs('/a.tex'));
        const engine = reload(first);
        const report = await engine.syncAll();
        assert.deepStrictEqual(await engine.restoreLocal(report.heldDeletes), []);
        assert.strictEqual(readLocal('/a.tex'), 'original\n');
        assert.deepStrictEqual(remote.removes, []);
    });

    it('12: a local removal of a remotely edited file is pulled', async () => {
        const first = await synced({'/a.tex': 'original\n'});
        fs.rmSync(abs('/a.tex'));
        remote.set('/a.tex', 'remote edit\n');
        await reload(first).syncAll();
        assert.strictEqual(readLocal('/a.tex'), 'remote edit\n');
        assert.deepStrictEqual(remote.removes, []);
    });

    it('13: a cancelled run leaves the remaining files alone, a later run finishes', async () => {
        const names = ['/a.tex', '/b.tex', '/c.tex', '/d.tex', '/e.tex'];
        const first = await synced(Object.fromEntries(names.map(name => [name, 'original\n'])));
        names.forEach(name => writeLocal(name, `edit of ${name}\n`));
        let started = 0;
        const engine = reload(first);
        const report = await engine.syncAll({isCancelled: () => started >= 2, onProgress: () => { started++; }});
        assert.strictEqual(report.cancelled, true);
        assert.deepStrictEqual(remote.writes, ['/a.tex', '/b.tex']);
        for (const name of names.slice(2)) {
            assert.strictEqual(remote.text(name), 'original\n');
            assert.strictEqual(readLocal(name), `edit of ${name}\n`);
        }
        const later = await engine.syncAll();
        assert.strictEqual(later.cancelled, false);
        names.forEach(name => assert.strictEqual(remote.text(name), `edit of ${name}\n`));
    });

    it('14: a failed download leaves the local file, the other files are synced', async () => {
        const first = await synced({'/a.tex': 'original\n', '/b.tex': 'original\n'});
        writeLocal('/a.tex', 'edit a\n');
        writeLocal('/b.tex', 'edit b\n');
        remote.failRead('/a.tex');
        const engine = reload(first);
        const report = await engine.syncAll();
        assert.deepStrictEqual(report.failed, [{path: '/a.tex', error: 'download failed'}]);
        assert.strictEqual(readLocal('/a.tex'), 'edit a\n');
        assert.strictEqual(remote.text('/a.tex'), 'original\n');
        assert.strictEqual(remote.text('/b.tex'), 'edit b\n');
        remote.failing.clear();
        assert.deepStrictEqual((await engine.syncAll()).failed, []);
        assert.strictEqual(remote.text('/a.tex'), 'edit a\n');
        assert.strictEqual(readLocal('/a.tex'), 'edit a\n');
    });

    it('15: a write the remote ignores is reported, and retried by the next run', async () => {
        const first = await synced({'/a.tex': 'original\n'});
        writeLocal('/a.tex', 'edited\n');
        remote.swallowWrite('/a.tex');
        const engine = reload(first);
        const report = await engine.syncAll();
        assert.deepStrictEqual(report.failed.map(f => f.path), ['/a.tex']);
        assert.strictEqual(readLocal('/a.tex'), 'edited\n');
        assert.strictEqual(await engine.base.hash('/a.tex'), hashOf(bytes('original\n')));
        remote.swallowed.clear();
        assert.deepStrictEqual((await engine.syncAll()).failed, []);
        assert.strictEqual(remote.text('/a.tex'), 'edited\n');
    });

    it('16: a write merged by the server ends up in the local file, with a backup', async () => {
        const first = await synced({'/a.tex': 'original\n'});
        writeLocal('/a.tex', 'edited\n');
        remote.transformWrite(content => bytes(str(content) + '\n% server'));
        await reload(first).syncAll();
        assert.strictEqual(remote.text('/a.tex'), 'edited\n\n% server');
        assert.strictEqual(readLocal('/a.tex'), 'edited\n\n% server');
        assert.ok(backups().includes('edited\n'));
    });

    it('17: state files and ignored files are never synced', async () => {
        writeLocal('/.overleaf/private.txt', 'state\n');
        writeLocal('/x.log', 'log\n');
        const engine = newEngine({isIgnored: relPath => relPath==='/x.log'});
        const report = await engine.syncAll();
        await engine.upload(['/.overleaf/private.txt', '/x.log']);
        engine.notify('/.overleaf/private.txt', 'local');
        engine.notify('/x.log', 'local');
        await engine.idle();
        assert.deepStrictEqual(report.heldUploads, []);
        assert.strictEqual(report.total, 0);
        assert.deepStrictEqual(remote.writes, []);
    });
});

describe('replicaSync live changes', () => {
    beforeEach(setup);
    afterEach(teardown);

    async function report(engine: ReplicaSyncEngine, relPath: string, side: 'local' | 'remote' = 'local') {
        engine.notify(relPath, side);
        await engine.idle();
    }

    it('18: echoes of a sync write nothing', async () => {
        const engine = await synced({'/a.tex': 'same\n'});
        const past = new Date('2020-01-01T00:00:00Z');
        fs.utimesSync(abs('/a.tex'), past, past);
        await report(engine, '/a.tex', 'local');
        await report(engine, '/a.tex', 'remote');
        assert.deepStrictEqual(remote.writes, []);
        assert.strictEqual(fs.statSync(abs('/a.tex')).mtimeMs, past.getTime());
        assert.strictEqual(readLocal('/a.tex'), 'same\n');
    });

    it('19: a second external edit is sent too', async () => {
        const engine = await synced({'/a.tex': 'original\n'});
        writeLocal('/a.tex', 'edit one\n');
        await report(engine, '/a.tex');
        await sleep(600);
        writeLocal('/a.tex', 'edit two\n');
        await report(engine, '/a.tex');
        assert.strictEqual(remote.text('/a.tex'), 'edit two\n');
    });

    it('20: a write through a temporary file never sends the temporary file', async () => {
        const engine = await synced({'/a.tex': 'original\n'});
        writeLocal('/a.tex.tmp', 'new content\n');
        engine.notify('/a.tex.tmp', 'local');
        fs.renameSync(abs('/a.tex.tmp'), abs('/a.tex'));
        await report(engine, '/a.tex');
        assert.strictEqual(remote.text('/a.tex'), 'new content\n');
        assert.deepStrictEqual(remote.writes, ['/a.tex']);
    });

    async function conflicted() {
        writeLocal('/a.tex', 'mine\n');
        remote.set('/a.tex', 'theirs\n');
        const engine = newEngine();
        await engine.syncAll();
        assert.deepStrictEqual(engine.conflicts, ['/a.tex']);
        return engine;
    }

    it('21a: a conflicted file is paused, resolving with local sends it', async () => {
        const engine = await conflicted();
        writeLocal('/a.tex', 'mine, edited\n');
        await report(engine, '/a.tex');
        assert.deepStrictEqual(remote.writes, []);
        await engine.resolveConflict('/a.tex', 'local');
        assert.strictEqual(remote.text('/a.tex'), 'mine, edited\n');
        assert.strictEqual(readLocal('/a.tex'), 'mine, edited\n');
        assert.deepStrictEqual(engine.conflicts, []);
    });

    it('21b: resolving with remote replaces the local file, with a backup', async () => {
        const engine = await conflicted();
        await engine.resolveConflict('/a.tex', 'remote');
        assert.strictEqual(readLocal('/a.tex'), 'theirs\n');
        assert.ok(backups().includes('mine\n'));
        assert.deepStrictEqual(engine.conflicts, []);
    });

    it('22: live removals are applied on the other side', async () => {
        const engine = await synced({'/a.tex': 'a\n', '/b.tex': 'b\n'});
        fs.rmSync(abs('/a.tex'));
        await report(engine, '/a.tex', 'local');
        assert.ok(!remote.files.has('/a.tex'));
        remote.files.delete('/b.tex');
        await report(engine, '/b.tex', 'remote');
        assert.ok(!exists('/b.tex'));
        assert.ok(backups().includes('b\n'));
    });

    it('23: removing a local folder removes its files on the remote', async () => {
        const engine = await synced({'/d/a.tex': 'a\n', '/d/b.tex': 'b\n'});
        fs.rmSync(abs('/d'), {recursive: true});
        await report(engine, '/d');
        assert.deepStrictEqual([...remote.removes].sort(), ['/d/a.tex', '/d/b.tex']);
        assert.strictEqual(remote.files.size, 0);
    });
});

describe('replicaSync BaseStore', () => {
    beforeEach(setup);
    afterEach(teardown);

    it('D1: entries survive a new store on the same folder', async () => {
        await new BaseStore(stateDir).set('/a.tex', bytes('text\n'));
        const store = new BaseStore(stateDir);
        assert.strictEqual(await store.hash('/a.tex'), hashOf(bytes('text\n')));
        assert.strictEqual(await store.text('/a.tex'), 'text\n');
    });

    it('D2: binary content keeps the hash but no text', async () => {
        const content = new Uint8Array([1, 0, 2]);
        await new BaseStore(stateDir).set('/a.bin', content);
        const store = new BaseStore(stateDir);
        assert.strictEqual(await store.hash('/a.bin'), hashOf(content));
        assert.strictEqual(await store.text('/a.bin'), undefined);
    });

    it('D3: a corrupt index is treated as empty', async () => {
        fs.mkdirSync(stateDir, {recursive: true});
        fs.writeFileSync(path.join(stateDir, 'index.json'), '{not json');
        const store = new BaseStore(stateDir);
        assert.deepStrictEqual(await store.paths(), []);
        assert.strictEqual(await store.hash('/a.tex'), undefined);
    });
});

// Beyond the requested rows: the user keeps typing while the engine talks to the server.
// The newest local content must stay in the file or in a backup.
describe('replicaSync local edits made during a sync', () => {
    beforeEach(setup);
    afterEach(teardown);

    const kept = (text: string) => readLocal('/a.tex').includes(text) || backups().some(b => b.includes(text));

    it('E1: an edit saved while a remote change is downloaded is not lost', async () => {
        const engine = await synced({'/a.tex': 'original\n'});
        remote.set('/a.tex', 'remote edit\n');
        const read = remote.read.bind(remote);
        remote.read = async relPath => {
            writeLocal('/a.tex', 'typed during download\n');
            return read(relPath);
        };
        await engine.syncAll();
        assert.ok(kept('typed during download'), 'the edit is neither in the file nor in a backup');
    });

    it('E2: an edit saved while a server-merged upload runs is not lost', async () => {
        const engine = await synced({'/a.tex': 'original\n'});
        writeLocal('/a.tex', 'first edit\n');
        remote.transformWrite(content => {
            writeLocal('/a.tex', 'typed during upload\n');
            return bytes(str(content) + '% server\n');
        });
        await engine.syncAll();
        assert.ok(kept('typed during upload'), 'the edit is neither in the file nor in a backup');
    });
});

describe('replicaSync paths that lead outside the folder', () => {
    let outer: string, dir: string;
    const memory = () => {
        const files = new Map<string, Uint8Array>();
        const writes: string[] = [];
        return {files, writes, side: {
            list: async (skip: (relPath: string) => boolean) => [...files.keys()].filter(file => !skip(file)),
            read: async (relPath: string) => files.get(relPath),
            write: async (relPath: string, content: Uint8Array) => { writes.push(relPath); files.set(relPath, content); },
            remove: async (relPath: string) => { files.delete(relPath); },
            removeDirIfEmpty: async () => {},
        }};
    };
    const engineFor = (remoteSide: any) => new ReplicaSyncEngine({
        local: new LocalFolderSide(dir), remote: remoteSide, stateDir: path.join(dir, '.overleaf'),
        isIgnored: () => false, settleMs: 5, retryDelayMs: 0,
    });
    beforeEach(() => {
        outer = fs.mkdtempSync(path.join(os.tmpdir(), 'replica-'));
        dir = path.join(outer, 'project');
        fs.mkdirSync(dir);
    });
    afterEach(() => fs.rmSync(outer, {recursive: true, force: true}));

    it('never writes a remote file whose name climbs out of the folder', async () => {
        const remote = memory();
        remote.files.set('/../escaped.txt', new TextEncoder().encode('x'));
        remote.files.set('/a/../../escaped2.txt', new TextEncoder().encode('x'));
        remote.files.set('/ok.tex', new TextEncoder().encode('ok'));
        const engine = engineFor(remote.side);
        await engine.syncAll();
        engine.notify('/../escaped.txt', 'remote');
        await engine.idle();
        assert.deepStrictEqual(fs.readdirSync(outer), ['project']);
        assert.strictEqual(fs.readFileSync(path.join(dir, 'ok.tex'), 'utf-8'), 'ok');
        engine.dispose();
    });

    it('never writes into .git or .vscode, whatever the ignore patterns are', async () => {
        const remote = memory();
        remote.files.set('/.vscode/tasks.json', new TextEncoder().encode('{}'));
        remote.files.set('/sub/.GIT/hooks/pre-commit', new TextEncoder().encode('#!/bin/sh'));
        remote.files.set('/.latexmkrc', new TextEncoder().encode('$pdf_mode = 1;'));
        const engine = engineFor(remote.side);
        await engine.syncAll();
        assert.ok(!fs.existsSync(path.join(dir, '.vscode')));
        assert.ok(!fs.existsSync(path.join(dir, 'sub')));
        assert.ok(fs.existsSync(path.join(dir, '.latexmkrc')), 'other dot files still sync');
        engine.dispose();
    });

    it('neither reads nor writes through a symbolic link', async () => {
        fs.writeFileSync(path.join(outer, 'secret.txt'), 'secret');
        fs.mkdirSync(path.join(outer, 'elsewhere'));
        fs.symlinkSync(path.join(outer, 'secret.txt'), path.join(dir, 'link.txt'));
        fs.symlinkSync(path.join(outer, 'elsewhere'), path.join(dir, 'linked'));
        const remote = memory();
        remote.files.set('/link.txt', new TextEncoder().encode('from the project'));
        remote.files.set('/linked/new.txt', new TextEncoder().encode('from the project'));
        const engine = engineFor(remote.side);
        const report = await engine.syncAll();
        assert.strictEqual(fs.readFileSync(path.join(outer, 'secret.txt'), 'utf-8'), 'secret');
        assert.deepStrictEqual(fs.readdirSync(path.join(outer, 'elsewhere')), []);
        assert.deepStrictEqual(remote.writes, [], 'the content behind the link is not uploaded');
        assert.deepStrictEqual(report.failed.map(f => f.path).sort(), ['/link.txt', '/linked/new.txt']);
        engine.dispose();
    });

    it('ignores entries of a tampered sync index', async () => {
        fs.mkdirSync(path.join(dir, '.overleaf', 'sync-base'), {recursive: true});
        fs.writeFileSync(path.join(dir, '.overleaf', 'sync-base', 'index.json'), JSON.stringify({version: 1, files: {
            '/../../victim.txt': {hash: 'a'.repeat(64), text: true},
            '/a.tex': {hash: '../../x', text: true},
            '/b.tex': {hash: 'b'.repeat(64), text: true},
        }}));
        const store = new BaseStore(path.join(dir, '.overleaf', 'sync-base'));
        assert.deepStrictEqual(await store.paths(), ['/b.tex']);
    });
});

describe('replicaSync isSafePath()', () => {
    it('accepts paths inside the folder only', () => {
        const { isSafePath } = require('../scm/replicaSync');
        for (const good of ['/a.tex', '/a/b.tex', '/a b/c..d.tex', '/.hidden']) { assert.ok(isSafePath(good), good); }
        for (const bad of ['a.tex', '/../a.tex', '/a/../../b', '/a/./b', '/a//b', '/a\\..\\b', '/a\0b', '/a/..']) { assert.ok(!isSafePath(bad), bad); }
    });
});

describe('replicaSync another project inside the folder', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replica-')); });
    afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

    it('never syncs a nested git repository, in a full sync or on a reported change', async () => {
        const writes: string[] = [];
        const files = new Map<string, Uint8Array>();
        const remoteSide = {
            list: async () => [...files.keys()],
            read: async (relPath: string) => files.get(relPath),
            write: async (relPath: string, content: Uint8Array) => { writes.push(relPath); files.set(relPath, content); },
            remove: async (relPath: string) => { files.delete(relPath); },
            removeDirIfEmpty: async () => {},
        };
        fs.mkdirSync(path.join(dir, 'clone', '.git'), {recursive: true});
        fs.mkdirSync(path.join(dir, 'clone', 'sections'), {recursive: true});
        fs.writeFileSync(path.join(dir, 'clone', 'sections', 'intro.tex'), 'other project');
        fs.writeFileSync(path.join(dir, 'main.tex'), 'this project');
        const engine = new ReplicaSyncEngine({
            local: new LocalFolderSide(dir), remote: remoteSide, stateDir: path.join(dir, '.overleaf'),
            isIgnored: relPath => relPath.includes('/.git'), settleMs: 5,
        });
        const report = await engine.syncAll();
        assert.deepStrictEqual(report.heldUploads, ['/main.tex']);

        engine.notify('/clone/sections/intro.tex', 'local');
        await engine.idle();
        assert.deepStrictEqual(writes, []);
        engine.dispose();
    });
});
