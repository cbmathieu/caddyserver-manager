const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createSnippetStore, createSnippetRouter, MAX_BYTES } = require('./snippets');

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'caddy-snippets-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

test('snippet files persist and stale/concurrent changes cannot overwrite the current version', async t => {
    const root = await fixture(t);
    const store = createSnippetStore(root);
    const first = await store.save('headers.caddy', 'header X-Test first\n', null, true);
    assert.match(first.importDirective, /^import "/);
    assert.deepEqual(await store.list(), [{ name: 'headers.caddy' }]);
    assert.equal((await createSnippetStore(root).read(first.name)).content, first.content);
    await assert.rejects(store.save(first.name, 'duplicate', null, true), { code: 'EEXIST' });
    await assert.rejects(store.save(first.name, 'missing revision'), { status: 428 });
    const attempts = await Promise.allSettled([
        store.save(first.name, 'header X-Test second\n', first.etag),
        store.save(first.name, 'header X-Test third\n', first.etag)
    ]);
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(attempts.find(result => result.status === 'rejected').reason.status, 412);
    await assert.rejects(store.remove(first.name, first.etag), { status: 412 });
    await fs.writeFile(path.join(root, first.name), 'header X-Test edited-externally\n');
    await assert.rejects(store.save(first.name, first.content, attempts[0].value.etag), { status: 412 });
    await store.remove(first.name, (await store.read(first.name)).etag);
    assert.deepEqual(await store.list(), []);
    assert.deepEqual((await fs.readdir(root)).filter(name => name.startsWith('.snippet-')), []);
});

test('unsafe names, oversized bodies, special files and symlinks are refused', async t => {
    const root = await fixture(t);
    const store = createSnippetStore(root);
    for (const name of ['../outside.caddy', '/etc/passwd', '.hidden.caddy', 'sub/file.caddy', 'a.caddy\0', 'a.conf']) {
        await assert.rejects(store.save(name, 'text', null, true), { status: 400 });
    }
    await assert.rejects(store.save('huge.caddy', 'a'.repeat(MAX_BYTES + 1), null, true), { status: 413 });
    await assert.rejects(store.save('nul.caddy', '\0', null, true), { status: 400 });
    await fs.mkdir(path.join(root, 'folder.caddy'));
    await assert.rejects(store.read('folder.caddy'), { status: 400 });
    if (process.platform !== 'win32') {
        const outside = path.join(root, 'private.txt');
        await fs.writeFile(outside, 'private');
        await fs.symlink(outside, path.join(root, 'link.caddy'));
        await assert.rejects(store.read('link.caddy'), { code: 'ELOOP' });
        await assert.rejects(store.save('link.caddy', 'changed', null, true), { code: 'EEXIST' });
        assert.equal(await fs.readFile(outside, 'utf8'), 'private');
        assert.deepEqual(await store.list(), []);
    }
});

test('HTTP API requires admin access and preserves preconditions for update/delete', async t => {
    const express = require('express');
    const root = await fixture(t);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        if (req.get('X-Test-Role')) req.user = { role: req.get('X-Test-Role') };
        next();
    });
    app.use('/api/snippets', createSnippetRouter({ directory: root }));
    const server = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api/snippets`;
    const request = (suffix = '', options = {}) => fetch(base + suffix, options);
    const headers = { 'X-Test-Role': 'admin', 'Content-Type': 'application/json' };
    assert.equal((await request()).status, 401);
    assert.equal((await request('', { headers: { 'X-Test-Role': 'viewer' } })).status, 403);
    const create = await request('', { method: 'POST', headers, body: JSON.stringify({ name: 'api.caddy', content: 'header X-Test original' }) });
    assert.equal(create.status, 201);
    assert.equal(create.headers.get('Cache-Control'), 'no-store');
    const first = await create.json();
    assert.equal((await request('/api.caddy', { method: 'PUT', headers, body: JSON.stringify({ content: 'updated' }) })).status, 428);
    const edit = await request('/api.caddy', { method: 'PUT', headers: { ...headers, 'If-Match': first.etag }, body: JSON.stringify({ content: 'header X-Test updated' }) });
    assert.equal(edit.status, 200);
    const second = await edit.json();
    assert.equal((await request('/api.caddy', { method: 'DELETE', headers: { ...headers, 'If-Match': first.etag } })).status, 412);
    assert.equal((await request('/api.caddy', { method: 'DELETE', headers: { ...headers, 'If-Match': second.etag } })).status, 204);
    assert.equal((await request('/api.caddy', { headers })).status, 404);
    assert.equal((await request('', { method: 'POST', headers, body: JSON.stringify({ name: '../bad.caddy', content: 'bad' }) })).status, 400);
    if (process.platform !== 'win32') {
        await fs.chmod(root, 0o555);
        try {
            assert.equal((await request('', { method: 'POST', headers, body: JSON.stringify({ name: 'readonly.caddy', content: 'text' }) })).status, 403);
        } finally { await fs.chmod(root, 0o700); }
    }
});

test('invalid UTF-8 is refused instead of being silently rewritten', async t => {
    const root = await fixture(t);
    await fs.writeFile(path.join(root, 'invalid.caddy'), Buffer.from([0xc3, 0x28]));
    await assert.rejects(createSnippetStore(root).read('invalid.caddy'), { status: 400 });
});
