const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const http = require('node:http');
const base = 'http://127.0.0.1:8080';
const password = process.env.ADMIN_PASSWORD;
const request = (url, options = {}) => fetch(base + url, {
    ...options, signal: AbortSignal.timeout(10000)
});
const post = (body, token) => ({ method: 'POST', headers: {
    'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {})
}, body: JSON.stringify(body) });

test('clean image, authentication, real Caddy routing and restart persistence', { timeout: 120000 }, async () => {
    assert.equal((await request('/')).status, 200);
    assert.equal((await request('/api/domains')).status, 401);
    assert.equal((await request('/api/snippets')).status, 401);
    assert.equal((await request('/api/auth/change-password', post({}))).status, 401);
    for (const username of ['admin', 'asifagaria']) {
        assert.equal((await request('/api/auth/login', post({ username, password: 'caddy123' }))).status, 401);
    }
    const login = await request('/api/auth/login', post({ username: 'admin', password }));
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const headers = { Authorization: `Bearer ${token}` };
    const snippetResponse = await request('/api/snippets', post({
        name: 'security_headers.caddy', content: 'header X-Snippet snippets-smoke\n'
    }, token));
    assert.equal(snippetResponse.status, 201, await snippetResponse.clone().text());
    const snippet = await snippetResponse.json();
    const adapted = execFileSync('docker', ['compose', 'exec', '-T', 'caddy-manager', 'node', '-e', `
        const fs = require('node:fs');
        const {execFileSync} = require('node:child_process');
        const file = '/data/snippet-import-check.Caddyfile';
        try {
            fs.writeFileSync(file, 'http://snippet.example.test {\\n' + process.argv[1] + '\\nrespond "ok"\\n}\\n');
            process.stdout.write(execFileSync('caddy', ['adapt', '--config', file, '--adapter', 'caddyfile']));
        } finally { fs.rmSync(file, {force:true}); }
    `, snippet.importDirective], { encoding: 'utf8' });
    assert.match(adapted, /snippets-smoke/);
    const users = JSON.parse(execFileSync('docker', ['compose', 'exec', '-T', 'caddy-manager', 'node', '-e',
        "require('./db').all('SELECT username FROM users',(e,r)=>{if(e)process.exit(1);console.log(JSON.stringify(r));process.exit()})"
    ], { encoding: 'utf8' }).trim().split('\n').at(-1));
    assert.deepEqual(users, [{ username: 'admin' }]);
    for (const endpoint of ['/api/caddy/build', '/api/caddy/control/stop', '/api/system/restart']) {
        assert.equal((await request(endpoint, post({}, token))).status, 409);
    }
    await new Promise((resolve, reject) => {
        const ws = new WebSocket('ws://127.0.0.1:8080/terminal');
        ws.onopen = () => { ws.close(); reject(new Error('Anonymous terminal accepted')); };
        ws.onerror = resolve;
    });
    // No dashboard/API routes may leak onto public :80/:443.
    const publicPing = await fetch('http://127.0.0.1:18080/api/ping');
    assert.doesNotMatch(await publicPing.text(), /pong/);
    const domain = await request('/api/domains', post({
        host: 'smoke.example.test', upstream: '127.0.0.1:4000', ssl: false, force_ssl: false, template: 'proxy'
    }, token));
    assert.equal(domain.status, 200, await domain.clone().text());
    // Node's fetch normalizes Host to the URL authority; use HTTP directly to
    // exercise a real virtual host without depending on external DNS.
    const route = () => new Promise((resolve, reject) => {
        const req = http.get({ hostname: '127.0.0.1', port: 18080, path: '/api/ping',
            headers: { Host: 'smoke.example.test' }, timeout: 10000 }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => body += chunk);
            res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('Virtual host request timed out')));
    });
    const before = await route();
    assert.equal(before.status, 200, before.body);
    assert.equal(JSON.parse(before.body).message, 'pong');
    const configBefore = await (await request('/api/caddy/config/', { headers })).json();
    const invalidSite = await request('/api/domains', post({
        host: 'invalid-snippet.example.test', upstream: '127.0.0.1:9', ssl: false, force_ssl: false, template: 'custom',
        custom_config: 'import /data/snippets/missing.caddy'
    }, token));
    assert.equal(invalidSite.status, 409);
    assert.deepEqual(await (await request('/api/caddy/config/', { headers })).json(), configBefore);
    const invalid = (await (await request('/api/domains', { headers })).json()).find(domain => domain.host === 'invalid-snippet.example.test');
    assert(invalid);
    assert.equal((await request(`/api/domains/${invalid.id}`, { method: 'DELETE', headers })).status, 200);
    // Change the password in SQLite, then verify bootstrap never resets it.
    const changedPassword = 'changed-password-stays-after-restart';
    assert.equal((await request('/api/auth/change-password', post({ currentPassword: password, newPassword: changedPassword }, token))).status, 200);
    execFileSync('docker', ['compose', 'restart', 'caddy-manager'], { stdio: 'inherit' });
    let healthy = false;
    for (let i = 0; i < 60; i++) {
        try { healthy = (await request('/api/health')).ok; } catch {}
        if (healthy) break;
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
    assert.ok(healthy, 'Stack became healthy after restart');
    assert.equal((await request('/api/auth/login', post({ username: 'admin', password }))).status, 401);
    assert.equal((await request('/api/auth/login', post({ username: 'admin', password: changedPassword }))).status, 200);
    const domains = await (await request('/api/domains', { headers })).json();
    assert.equal(domains.length, 1);
    assert.equal(domains[0].host, 'smoke.example.test');
    assert.deepEqual(await (await request('/api/caddy/config/', { headers })).json(), configBefore);
    const persistedSnippet = await request('/api/snippets/security_headers.caddy', { headers });
    assert.equal(persistedSnippet.status, 200);
    assert.equal((await persistedSnippet.json()).content, snippet.content);
    const after = await route();
    assert.equal(after.status, 200, after.body);
    assert.equal(JSON.parse(after.body).message, 'pong');
});
