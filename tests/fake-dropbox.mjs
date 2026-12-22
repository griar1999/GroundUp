// tests/fake-dropbox.mjs
// A stand-in for Dropbox's HTTP API used by the Dropbox tests (tests/dropbox-folders.test.mjs,
// tests/folder-locks.test.mjs): list_folder (+ continue), get_metadata, download, upload and move_v2 over an in-memory
// tree of files, with folder ids that stay the same when a folder moves, as in Dropbox.

/** A small Dropbox: files by path, each with an id; list_folder pages and a cursor that sees later additions. */
export function fakeDropbox() {
  const tree = new Map();
  let n = 0;
  const add = (path, bytes) => tree.set(path, { id: `id:${++n}`, bytes });
  const sent = [];
  let seenUpTo = 0;
  // Folders have ids of their own that stay the same when a folder moves, as in Dropbox.
  const folderIds = new Map();
  let f = 0;
  const folderId = (path) => { const k = path.toLowerCase(); if (!folderIds.has(k)) folderIds.set(k, `id:f${++f}`); return folderIds.get(k); };
  const isFolder = (path) => [...tree.keys()].some((p) => p.toLowerCase().startsWith(`${path.toLowerCase()}/`));
  const move = (from, to) => {
    for (const [path, v] of [...tree]) if (path.toLowerCase().startsWith(`${from.toLowerCase()}/`)) { tree.delete(path); tree.set(to + path.slice(from.length), v); }
    for (const [k, id] of [...folderIds]) if (k === from.toLowerCase() || k.startsWith(`${from.toLowerCase()}/`)) { folderIds.delete(k); folderIds.set(to.toLowerCase() + k.slice(from.length), id); }
  };
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
    if (u.endsWith('/oauth2/token')) return json({ access_token: 'a', refresh_token: 'r' });
    if (u.includes('get_current_account')) return json({ name: { display_name: 'Elite' } });
    const entriesUnder = (base, recursive) => {
      const low = base.toLowerCase();
      const out = new Map();
      for (const [path, f] of tree) {
        if (!path.toLowerCase().startsWith(`${low}/`)) continue;
        const rest = path.slice(base.length + 1).split('/');
        if (rest.length === 1 || recursive) out.set(path, { '.tag': 'file', name: rest.at(-1), path_display: path, path_lower: path.toLowerCase(), id: f.id, size: f.bytes.length });
        if (rest.length > 1) { const folder = `${base}/${rest[0]}`; out.set(folder, { '.tag': 'folder', name: rest[0], path_display: folder, path_lower: folder.toLowerCase(), id: folderId(folder) }); }
      }
      return [...out.values()];
    };
    if (u.endsWith('/files/list_folder')) {
      const body = JSON.parse(init.body);
      const base = body.path;
      if (base && ![...tree.keys()].some((p) => p.toLowerCase().startsWith(`${base.toLowerCase()}/`))) return json({ error_summary: 'path/not_found/' }, 409);
      seenUpTo = n;
      return json({ entries: entriesUnder(base, body.recursive), cursor: `c:${base}:${n}`, has_more: false });
    }
    if (u.endsWith('/files/list_folder/continue')) {
      const [, base, since] = JSON.parse(init.body).cursor.split(':');
      const fresh = entriesUnder(base, true).filter((e) => e['.tag'] === 'file' && Number(e.id.slice(3)) > Number(since));
      return json({ entries: fresh, cursor: `c:${base}:${n}`, has_more: false });
    }
    if (u.endsWith('/files/get_metadata')) {
      const want = JSON.parse(init.body).path;
      const byId = want.startsWith('id:f') ? [...folderIds].find(([, id]) => id === want)?.[0] : null;
      const lower = byId ?? want.toLowerCase();
      const path = [...tree.keys()].map((p) => p.slice(0, lower.length)).find((p) => p.toLowerCase() === lower && isFolder(p));
      if (!path) return json({ error_summary: 'path/not_found/' }, 409);
      return json({ '.tag': 'folder', name: path.split('/').at(-1), path_display: path, path_lower: path.toLowerCase(), id: folderId(path) });
    }
    if (u.endsWith('/files/download')) {
      const want = JSON.parse(init.headers['dropbox-api-arg']).path;
      const hit = [...tree.entries()].find(([path, f]) => f.id === want || path === want);
      return hit ? new Response(hit[1].bytes, { status: 200 }) : json({}, 409);
    }
    if (u.endsWith('/files/move_v2')) {
      const { from_path: from, to_path: to } = JSON.parse(init.body);
      const hit = [...tree.entries()].find(([path, f]) => f.id === from || path.toLowerCase() === from.toLowerCase());
      if (!hit) return json({ error_summary: 'from_lookup/not_found/' }, 409);
      tree.delete(hit[0]);
      tree.set(to, hit[1]);
      return json({ metadata: { '.tag': 'file', path_display: to, id: hit[1].id } });
    }
    if (u.endsWith('/files/upload')) {
      const arg = JSON.parse(init.headers['dropbox-api-arg']);
      sent.push(arg.path);
      add(arg.path, init.body);
      return json({ path_display: arg.path, id: tree.get(arg.path).id });
    }
    return json({}, 404);
  };
  return { add, sent, fetchFn, tree, move, seen: () => seenUpTo };
}

