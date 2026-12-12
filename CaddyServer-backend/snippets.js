const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const MAX_BYTES = 64 * 1024;
const VALID_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.caddy$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const etag = content => '"' + createHash('sha256').update(content).digest('hex') + '"';

function createSnippetStore(directory) {
    const root = path.resolve(directory);
    let queue = Promise.resolve();
    const serialize = operation => {
        const next = queue.then(operation);
        queue = next.catch(() => {});
        return next;
    };
    const filename = name => {
        if (typeof name !== 'string' || !VALID_NAME.test(name)) {
            throw fail(400, 'Use 1–64 letters, digits, underscores or hyphens, followed by .caddy.');
        }
        return path.join(root, name);
    };
    const checkContent = content => {
        if (typeof content !== 'string' || content.includes('\0')) throw fail(400, 'Snippet content must be text without NUL characters.');
        if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) throw fail(413, 'Snippets are limited to 64 KiB.');
    };
    const ready = () => fs.mkdir(root, { recursive: true });
    async function read(name) {
        const target = filename(name);
        const entry = await fs.lstat(target);
        if (entry.isSymbolicLink()) throw Object.assign(fail(400, 'Symbolic links cannot be managed as snippets.'), { code: 'ELOOP' });
        if (!entry.isFile()) throw fail(400, 'Only regular snippet files can be managed.');
        const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = await handle.stat();
            if (!stat.isFile()) throw fail(400, 'Only regular snippet files can be managed.');
            if (stat.size > MAX_BYTES) throw fail(413, 'Snippets are limited to 64 KiB.');
            let content;
            try { content = new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile()); }
            catch (error) {
                if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') throw fail(400, 'Snippet files must contain valid UTF-8 text.');
                throw error;
            }
            checkContent(content);
            return { name, content, etag: etag(content), modifiedAt: stat.mtime.toISOString(),
                importDirective: `import ${JSON.stringify(path.join(root, name))}` };
        } finally { await handle.close(); }
    }
    function checkRevision(current, revision) {
        if (!revision) throw fail(428, 'A version is required. Reopen the snippet before changing it.');
        if (current.etag !== revision) throw fail(412, 'This snippet changed. Reopen it before saving or deleting.');
    }
    return {
        directory: root,
        async list() {
            await ready();
            const entries = await fs.readdir(root, { withFileTypes: true });
            const snippets = entries.filter(entry => entry.isFile() && VALID_NAME.test(entry.name))
                .map(entry => ({ name: entry.name }));
            return snippets.sort((a, b) => a.name.localeCompare(b.name));
        },
        read,
        save(name, content, revision, create = false) {
            return serialize(async () => {
                const target = filename(name);
                checkContent(content);
                await ready();
                let mode = 0o644;
                if (!create) {
                    checkRevision(await read(name), revision);
                    // Retain restrictions of an existing file, including private snippets.
                    mode = (await fs.lstat(target)).mode & 0o777;
                }
                const temporary = path.join(root, `.snippet-${randomUUID()}.tmp`);
                try {
                    const handle = await fs.open(temporary, 'wx', 0o600);
                    try {
                        await handle.writeFile(content, 'utf8');
                        await handle.chmod(mode);
                        await handle.sync();
                    } finally { await handle.close(); }
                    // link refuses to replace an existing file (including a symlink).
                    if (create) await fs.link(temporary, target);
                    else await fs.rename(temporary, target);
                } finally { await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
                return read(name);
            });
        },
        remove(name, revision) {
            return serialize(async () => {
                checkRevision(await read(name), revision);
                await fs.unlink(filename(name));
            });
        }
    };
}

function createSnippetRouter({ directory } = {}) {
    const router = require('express').Router();
    const store = createSnippetStore(directory || process.env.SNIPPETS_DIR ||
        (process.env.CONTAINER_MODE === 'true' ? '/data/snippets' : '/etc/caddy/snippets'));
    // This router is installed after the application's JWT authentication.
    router.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (!req.user) return res.status(401).json({ error: 'Authentication required.' });
        if (!['admin', 'superuser'].includes(req.user.role)) return res.status(403).json({ error: 'Administrator access required.' });
        next();
    });
    router.get('/', async (req, res) => {
        res.json({ directory: store.directory, snippets: await store.list(), maxBytes: MAX_BYTES });
    });
    router.get('/:name', async (req, res) => {
        const snippet = await store.read(req.params.name);
        res.set('ETag', snippet.etag).json(snippet);
    });
    router.post('/', async (req, res) => {
        const snippet = await store.save(req.body?.name, req.body?.content, null, true);
        res.status(201).set('ETag', snippet.etag).json(snippet);
    });
    router.put('/:name', async (req, res) => {
        const snippet = await store.save(req.params.name, req.body?.content, req.get('If-Match'));
        res.set('ETag', snippet.etag).json(snippet);
    });
    router.delete('/:name', async (req, res) => {
        await store.remove(req.params.name, req.get('If-Match'));
        res.status(204).end();
    });
    router.use((error, req, res, next) => {
        const known = {
            ENOENT: [404, 'Snippet not found.'],
            EEXIST: [409, 'A snippet with this name already exists.'],
            ELOOP: [400, 'Symbolic links cannot be managed as snippets.'],
            EACCES: [403, 'The snippets directory is not writable or readable by this service.'],
            EPERM: [403, 'The snippets directory is not writable or readable by this service.'],
            EROFS: [403, 'The snippets directory is read-only. Configure a writable snippets mount.']
        }[error.code];
        const [status, message] = known || [error.status || 500, error.status ? error.message : 'Unable to access snippets.'];
        res.status(status).json({ error: message });
    });
    return router;
}

module.exports = { createSnippetStore, createSnippetRouter, MAX_BYTES };
