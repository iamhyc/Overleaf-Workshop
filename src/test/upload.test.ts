import * as assert from 'assert';
import * as http from 'http';
import { AddressInfo } from 'net';
import Module = require('module');

// The API imports 'vscode', which only exists inside the extension host.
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
const moduleAny = Module as any;
const originalLoad = moduleAny._load;
moduleAny._load = function (request: string, ...rest: any[]) {
    return request === 'vscode' ? stub() : originalLoad.call(this, request, ...rest);
};
const { BaseAPI } = require('../api/base');
moduleAny._load = originalLoad;

describe('BaseAPI.uploadFile', () => {
    it('sends the file as a multipart form the server can read', async () => {
        const seen = {contentType: '', body: ''};
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                seen.contentType = String(req.headers['content-type']);
                seen.body = Buffer.concat(chunks).toString('latin1');
                res.writeHead(200, {'Content-Type': 'application/json'});
                res.end(JSON.stringify({success: true, entity_id: 'id1', entity_type: 'doc'}));
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
            const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
            const identity = {csrfToken: 'token', cookies: 'a=b'};
            const res = await new BaseAPI(url).uploadFile(identity, 'p', 'folder1', 'new.tex', new TextEncoder().encode('\\section{New}\n'));

            assert.strictEqual(res.type, 'success', res.message);
            assert.deepStrictEqual(res.entity, {_type: 'doc', _id: 'id1', name: 'new.tex'});
            const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(seen.contentType)?.[1];
            assert.ok(boundary, `content type: ${seen.contentType}`);
            assert.ok(seen.body.includes(`--${boundary}`), 'the body uses the announced boundary');
            assert.match(seen.body, /name="qqfile"; filename="new.tex"/);
            assert.match(seen.body, /name="targetFolderId"\r\n\r\nfolder1/);
            assert.ok(seen.body.includes('\\section{New}\n'), 'the file content is in the body');
        } finally {
            server.close();
        }
    });
});
