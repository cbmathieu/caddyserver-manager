// Runs in a disposable image with --network none; the Caddy API is a local mock.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');

test('real Caddy imports snippets; invalid/deleted imports never replace live routes', { timeout: 30000 }, async t => {
    let current = JSON.parse(fs.readFileSync('/app/docker/caddy.json', 'utf8'));
    let writes = 0;
    const mock = http.createServer((req, res) => {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            if (req.method !== 'GET') { current = JSON.parse(body); writes++; }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(current));
        });
    });
    await new Promise(resolve => mock.listen(29119, '127.0.0.1', resolve));
    let child;
    t.after(async () => {
        if (child && child.exitCode === null) {
            const closed = new Promise(resolve => child.once('close', resolve));
            child.kill('SIGTERM'); await closed;
        }
        await new Promise(resolve => mock.close(resolve));
    });
    const start = () => {
        child = spawn(process.execPath, ['/app/CaddyServer-backend/server.js'], {
            env: { ...process.env, CONTAINER_MODE: 'true', CADDY_SKIP_INITIAL_SYNC: 'true',
                PORT: '24000', CADDY_ADMIN_API: 'http://127.0.0.1:29119',
                DATABASE_PATH: '/tmp/snippets-integration.sqlite', SNIPPETS_DIR: '/tmp/managed-snippets',
                JWT_SECRET: 'snippets-test-secret-at-least-thirty-two-characters', ADMIN_PASSWORD: 'snippets-test-password-2026' },
            stdio: ['ignore', 'inherit', 'inherit']
        });
    };
    const request = (url, options = {}) => fetch('http://127.0.0.1:24000' + url, {
        ...options, headers: { ...options.headers, Connection: 'close' }, signal: AbortSignal.timeout(10000)
    });
    const ready = async () => {
        for (let i = 0; i < 80; i++) {
            try { if ((await request('/api/health')).ok) return; } catch {}
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw Error('Backend failed to start');
    };
    start(); await ready();
    assert.equal(writes, 0);
    const login = await request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'snippets-test-password-2026' }) });
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const post = body => ({ method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal((await request('/api/snippets')).status, 401);
    const create = await request('/api/snippets', post({ name: 'headers.caddy', content: 'header X-Snippet first\n' }));
    assert.equal(create.status, 201);
    let snippet = await create.json();
    const domain = await request('/api/domains', post({ host: 'snippet.example.test', upstream: '127.0.0.1:9', ssl: false, force_ssl: false,
        template: 'custom', custom_config: snippet.importDirective + '\nrespond "ok"' }));
    assert.equal(domain.status, 200, await domain.clone().text());
    assert.equal(writes, 1);
    assert.match(JSON.stringify(current), /X-Snippet/);
    const original = structuredClone(current);
    const invalid = await request('/api/snippets/headers.caddy', { method: 'PUT',
        headers: { ...headers, 'If-Match': snippet.etag }, body: JSON.stringify({ content: 'not_a_caddy_directive broken\n' }) });
    assert.equal(invalid.status, 200);
    snippet = await invalid.json();
    assert.equal(writes, 1, 'Saving a file must never reload Caddy');
    assert.equal((await request('/api/caddy/reload', post({}))).status, 500);
    assert.equal(writes, 1);
    assert.deepEqual(current, original);
    const fixed = await request('/api/snippets/headers.caddy', { method: 'PUT',
        headers: { ...headers, 'If-Match': snippet.etag }, body: JSON.stringify({ content: 'header X-Snippet second\n' }) });
    assert.equal(fixed.status, 200);
    snippet = await fixed.json();
    assert.equal((await request('/api/caddy/reload', post({}))).status, 200);
    assert.equal(writes, 2);
    assert.match(JSON.stringify(current), /second/);
    const closed = new Promise(resolve => child.once('close', resolve));
    child.kill('SIGTERM'); await closed;
    start(); await ready();
    const persisted = await request('/api/snippets/headers.caddy', { headers });
    assert.equal(persisted.status, 200);
    assert.equal((await persisted.json()).content, snippet.content);
    assert.equal(writes, 2, 'Restart must not reapply configuration');
    assert.equal((await request('/api/snippets/headers.caddy', { method: 'DELETE',
        headers: { ...headers, 'If-Match': snippet.etag } })).status, 204);
    const beforeDeleteReload = structuredClone(current);
    assert.equal((await request('/api/caddy/reload', post({}))).status, 500);
    assert.equal(writes, 2);
    assert.deepEqual(current, beforeDeleteReload);
});
