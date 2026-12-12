import React, { useEffect, useRef, useState } from 'react';
import { Copy, FileCode, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import clsx from 'clsx';
import api from '../api';

export default function Snippets({ theme, onDirtyChange }) {
    const [items, setItems] = useState([]);
    const [directory, setDirectory] = useState('');
    const [selected, setSelected] = useState(null);
    const [name, setName] = useState('');
    const [content, setContent] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const mounted = useRef(true);
    const dirty = selected ? content !== selected.content : Boolean(name || content);
    useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
    useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);
    const flat = theme === 'manager' || theme === 'flat';
    const panel = clsx('rounded-2xl border p-5', flat ? 'bg-[var(--surface-bg)] border-[var(--glass-border)]' : 'bg-white/5 border-white/10');
    const input = 'w-full rounded-lg border border-slate-500/30 bg-transparent p-3 outline-none focus:border-cyan-500';
    const button = 'inline-flex items-center gap-2 rounded-lg border border-slate-500/30 px-3 py-2 text-sm disabled:opacity-40';

    const refresh = async () => {
        const { data } = await api.get('/snippets');
        if (mounted.current) { setItems(data.snippets); setDirectory(data.directory); }
    };
    useEffect(() => {
        mounted.current = true;
        setBusy(true);
        refresh().catch(e => { if (mounted.current) setError(e.response?.data?.error || 'Unable to load snippets.'); })
            .finally(() => { if (mounted.current) setBusy(false); });
        return () => { mounted.current = false; };
    }, []);
    useEffect(() => {
        const guard = event => { if (dirty) { event.preventDefault(); event.returnValue = ''; } };
        window.addEventListener('beforeunload', guard);
        return () => window.removeEventListener('beforeunload', guard);
    }, [dirty]);

    const discard = () => !dirty || window.confirm('Discard your unsaved snippet changes?');
    const run = async action => {
        setBusy(true); setError(''); setNotice('');
        try { await action(); } catch (e) {
            if (mounted.current) setError(e.response?.data?.error || e.message || 'Unable to manage snippets.');
        } finally { if (mounted.current) setBusy(false); }
    };
    const open = item => {
        if (!discard()) return;
        run(async () => {
            const { data } = await api.get(`/snippets/${encodeURIComponent(item.name)}`);
            if (mounted.current) { setSelected(data); setName(data.name); setContent(data.content); }
        });
    };
    const create = () => {
        if (!discard()) return;
        setSelected(null); setName(''); setContent(''); setError(''); setNotice('');
    };
    const save = event => {
        event.preventDefault();
        const filename = name.endsWith('.caddy') ? name : `${name}.caddy`;
        run(async () => {
            const { data } = selected
                ? await api.put(`/snippets/${encodeURIComponent(selected.name)}`, { content }, { headers: { 'If-Match': selected.etag } })
                : await api.post('/snippets', { name: filename, content });
            if (!mounted.current) return;
            setSelected(data); setName(data.name); setContent(data.content);
            setNotice('Saved. Caddy has not been reloaded. Apply the affected site configuration when ready.');
            await refresh();
        });
    };
    const remove = () => {
        if (!selected || !window.confirm(`Delete ${selected.name}? Sites importing it must be updated before their next reload.${dirty ? ' Unsaved changes will also be discarded.' : ''}`)) return;
        run(async () => {
            await api.delete(`/snippets/${encodeURIComponent(selected.name)}`, { headers: { 'If-Match': selected.etag } });
            if (!mounted.current) return;
            setSelected(null); setName(''); setContent('');
            setNotice('Deleted. Caddy has not been reloaded.');
            await refresh();
        });
    };

    return <section className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
            <div><h2 className="flex items-center gap-3 text-2xl font-bold"><FileCode /> Snippets</h2>
                <p className="mt-2 text-sm opacity-70">Reusable Caddyfile directives for Custom sites. Files persist across restarts.</p></div>
            <div className="flex gap-2">
                <button className={button} disabled={busy} onClick={() => run(refresh)}><RefreshCw size={16} /> Refresh list</button>
                <button className={button} disabled={busy} onClick={create}><Plus size={16} /> New snippet</button>
            </div>
        </div>
        {error && <p role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-red-400">{error}</p>}
        {notice && <p role="status" className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-emerald-400">{notice}</p>}
        <div className="grid items-start gap-5 lg:grid-cols-[260px_minmax(0,1fr)]">
            <aside className={panel} aria-label="Saved snippets">
                <p className="mb-4 break-all text-xs opacity-60">{directory || 'Loading directory…'}</p>
                {!items.length && <p className="text-sm opacity-60">{busy ? 'Loading…' : 'No snippets yet. Create your first reusable configuration.'}</p>}
                <ul className="space-y-2">{items.map(item => <li key={item.name}>
                    <button disabled={busy} onClick={() => open(item)}
                        className={clsx('w-full break-all rounded-lg px-3 py-2 text-left text-sm disabled:opacity-40', selected?.name === item.name ? 'bg-cyan-500/20 text-cyan-500' : 'hover:bg-slate-500/10')}>
                        {item.name}
                    </button>
                </li>)}</ul>
            </aside>
            <form className={clsx(panel, 'min-w-0 space-y-4')} onSubmit={save}>
                <div className="flex items-center justify-between gap-3"><h3 className="font-semibold">{selected ? 'Edit snippet' : 'New snippet'}{dirty ? ' · Unsaved changes' : ''}</h3>
                    {selected && <button type="button" className={button} disabled={busy} onClick={remove}><Trash2 size={16} /> Delete</button>}</div>
                <label className="block space-y-2 text-sm"><span>Filename</span>
                    <input className={input} value={name} onChange={e => setName(e.target.value)} disabled={busy || Boolean(selected)}
                        required maxLength={70} placeholder="security_headers.caddy" /></label>
                <label className="block space-y-2 text-sm"><span>Caddyfile directives (64 KiB maximum)</span>
                    <textarea className={clsx(input, 'min-h-80 resize-y font-mono text-sm')} value={content}
                        onChange={e => setContent(e.target.value)} disabled={busy} spellCheck={false}
                        placeholder={'header {\n    X-Content-Type-Options nosniff\n}'} /></label>
                {selected && <div className="rounded-lg border border-slate-500/20 p-3 text-sm">
                    <p className="mb-2 opacity-70">Use this directive inside a Custom site:</p>
                    <code className="break-all">{selected.importDirective}</code>
                    <button type="button" className={clsx(button, 'mt-3')} disabled={busy}
                        onClick={() => run(async () => { await navigator.clipboard.writeText(selected.importDirective); setNotice('Import directive copied.'); })}>
                        <Copy size={16} /> Copy import
                    </button>
                </div>}
                <p className="text-xs opacity-60">Saving stores the file without applying it. Caddyfile syntax is validated when the site configuration is applied. Review imports before deleting a snippet.</p>
                <button type="submit" className={clsx(button, 'bg-cyan-500/15 text-cyan-500')} disabled={busy || !dirty || !name.trim()}>
                    <Save size={16} /> {busy ? 'Working…' : 'Save snippet'}
                </button>
            </form>
        </div>
    </section>;
}
