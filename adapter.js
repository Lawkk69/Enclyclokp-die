/* Couche d'adaptation : fait croire au site qu'il tourne dans Claude (window.claude.use)
   alors que les données viennent de Supabase. Aucun changement dans le reste du code. */
(() => {
  const CFG = window.ENCYCLO_CONFIG || {};
  const configured = CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY && !/VOTRE-/.test(CFG.SUPABASE_URL + CFG.SUPABASE_ANON_KEY);
  window.BLOB_URL = (CFG.SUPABASE_URL || '') + '/storage/v1/object/public/assets/';

  if (!configured || !window.supabase) {
    window.claude = {use: async () => null};
    document.addEventListener('DOMContentLoaded', () => {
      const d = document.createElement('div');
      d.style.cssText = 'position:fixed;inset:auto 12px 12px 12px;z-index:99999;background:#fff3cd;color:#222;border:2px solid #e0a800;padding:10px 14px;font:14px system-ui';
      d.textContent = configured ? 'Supabase ne se charge pas (connexion internet ?).' : 'Site non configuré : renseigne config.js (adresse et clé Supabase).';
      document.body.append(d);
    });
    return;
  }

  // Les nouvelles clés « sb_publishable_… » ne sont pas des JWT : on ne doit pas les envoyer en Authorization.
  const KEY = CFG.SUPABASE_ANON_KEY;
  const keyFetch = (input, init) => {
    if (KEY.startsWith('sb_') && init && init.headers) {
      const h = new Headers(init.headers);
      if (h.get('Authorization') === 'Bearer ' + KEY) h.delete('Authorization');
      init = {...init, headers: h};
    }
    return fetch(input, init);
  };
  const sb = window.supabase.createClient(CFG.SUPABASE_URL, KEY, {realtime: {params: {eventsPerSecond: 10}}, global: {fetch: keyFetch}});
  const report = e => {
    console.error('[Encyclokpédie] Supabase :', e);
    let b = document.getElementById('sbErr');
    if (!b) { b = document.createElement('div'); b.id = 'sbErr'; b.style.cssText = 'position:fixed;left:10px;bottom:10px;z-index:99999;max-width:min(520px,90vw);background:#fff3cd;color:#222;border:2px solid #e0a800;padding:8px 12px;font:12px/1.4 system-ui;border-radius:6px'; (document.body || document.documentElement).append(b); }
    b.textContent = 'Erreur de connexion à Supabase : ' + ((e && (e.message || e.code)) || e) + ' (détails dans la console F12)';
  };
  let session = null, isMod = false;
  const ready = (async () => {
    try {
      const {data} = await sb.auth.getSession(); session = data.session;
      if (session) { const r = await sb.rpc('is_mod'); isMod = r.data === true; }
    } catch (e) {}
  })();

  const fail = error => {
    const denied = error && (error.code === '42501' || error.status === 401 || error.status === 403 || /row-level security|permission denied/i.test(error.message || ''));
    return Object.assign(new Error(denied ? 'Écriture refusée : connecte-toi en modérateur.' : (error && error.message) || 'Erreur réseau'), {code: denied ? 'invalid_argument' : (error && error.code) || 'error'});
  };
  const clean = v => JSON.parse(JSON.stringify(v));
  const merge = (a, b) => {
    const o = {...a};
    for (const k of Object.keys(b)) {
      const v = b[k]; if (v === undefined) continue;
      const isO = x => x && typeof x === 'object' && !Array.isArray(x);
      o[k] = isO(v) && isO(o[k]) ? merge(o[k], v) : v;
    }
    return o;
  };
  const split = path => { const i = path.indexOf('/'); return [path.slice(0, i), path.slice(i + 1)]; };

  // écritures récentes : le site s'en sert pour ne pas annoncer « fiche débloquée » au modérateur lui-même
  const recent = new Map();
  const mark = (col, id) => { recent.set(col + '/' + id, Date.now()); };
  const pending = (col, id) => Date.now() - (recent.get(col + '/' + id) || 0) < 4000;

  const mkDoc = (col, id, data) => ({id, exists: true, data: () => data, metadata: {fromCache: false, hasPendingWrites: pending(col, id)}});
  const mkSnap = (col, rows) => {
    const docs = rows.map(r => mkDoc(col, r.id, r.data));
    return {docs, size: docs.length, empty: !docs.length, metadata: {fromCache: false, hasPendingWrites: false}};
  };

  const subs = {};
  function subCol(col, next, err) {
    let s = subs[col];
    if (!s) {
      s = subs[col] = {fns: new Set(), busy: false, again: false, last: null, t: null};
      s.load = async () => {
        if (s.busy) { s.again = true; return; }
        s.busy = true;
        try {
          let all = [];
          for (let from = 0; ; from += 1000) {   // la base renvoie 1000 lignes au plus par requête
            const {data, error} = await sb.from('docs').select('id,data').eq('col', col).order('id').range(from, from + 999);
            if (error) throw fail(error);
            all = all.concat(data || []);
            if (!data || data.length < 1000) break;
          }
          const sig = JSON.stringify(all);
          if (s.sig === sig && s.last) return;   // rien de neuf : on ne redessine pas la page (sinon les tableaux remontent en haut)
          s.sig = sig; s.last = mkSnap(col, all);
          const eb = document.getElementById('sbErr'); if (eb) eb.remove();
          [...s.fns].forEach(f => f.next(s.last));
        } catch (e) { report(e); [...s.fns].forEach(f => f.err && f.err(e)); }
        finally { s.busy = false; if (s.again) { s.again = false; s.load(); } }
      };
      sb.channel('docs-' + col).on('postgres_changes', {event: '*', schema: 'public', table: 'docs', filter: 'col=eq.' + col}, () => { clearTimeout(s.t); s.t = setTimeout(s.load, 150); }).subscribe();
      setInterval(s.load, 30000); // filet de sécurité si le temps réel est coupé
    }
    const f = {next, err};
    s.fns.add(f);
    if (s.last) setTimeout(() => next(mkSnap(col, s.last.docs.map(d => ({id: d.id, data: d.data()})))), 0); else s.load();
    return () => s.fns.delete(f);
  }
  const touch = col => { if (subs[col]) subs[col].load(); };

  const db = {
    doc(path) {
      const [col, id] = split(path);
      return {
        path, id,
        async get() {
          const {data, error} = await sb.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle();
          if (error) throw fail(error);
          return data ? mkDoc(col, id, data.data) : {id, exists: false, data: () => undefined, metadata: {fromCache: false, hasPendingWrites: false}};
        },
        async set(d) {
          mark(col, id);
          // les avis des joueurs (anonymes) sont de simples ajouts : pas d'écrasement possible
          const row = {col, id, data: clean(d), updated_at: new Date().toISOString()};
          const {error} = col === 'reviews' ? await sb.from('docs').insert(row) : await sb.from('docs').upsert(row);
          if (error) throw fail(error);
          touch(col);
        },
        async update(d) {
          const {data, error} = await sb.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle();
          if (error) throw fail(error);
          if (!data) throw Object.assign(new Error('Document introuvable'), {code: 'not_found'});
          mark(col, id);
          const r = await sb.from('docs').upsert({col, id, data: merge(data.data, clean(d)), updated_at: new Date().toISOString()});
          if (r.error) throw fail(r.error);
          touch(col);
        },
        async delete() {
          mark(col, id);
          const {error} = await sb.from('docs').delete().eq('col', col).eq('id', id);
          if (error) throw fail(error);
          touch(col);
        },
        onSnapshot(next, err) {
          return subCol(col, snap => {
            const d = snap.docs.find(x => x.id === id);
            next(d || {id, exists: false, data: () => undefined, metadata: {fromCache: false, hasPendingWrites: false}});
          }, err);
        }
      };
    },
    collection(col) {
      return {onSnapshot: (next, err) => subCol(col, next, err)};
    }
  };

  const OK_TYPE = /^(image\/|video\/|audio\/|application\/pdf$)/;
  const rid = () => [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
  const assets = {
    async upload(file) {
      if (file.size > 20 * 1024 * 1024) throw Object.assign(new Error('Fichier trop lourd'), {code: 'too_large'});
      if (!OK_TYPE.test(file.type || '')) throw Object.assign(new Error('Format non pris en charge'), {code: 'unsupported_type'});
      const id = rid();
      const {error} = await sb.storage.from('assets').upload(id, file, {contentType: file.type, cacheControl: '31536000'});
      if (error) throw fail(error);
      return {id, url: window.BLOB_URL + id, sizeBytes: file.size, contentType: file.type};
    },
    async delete(id) {
      const {error} = await sb.storage.from('assets').remove([id]);
      if (error) throw fail(error);
    }
  };

  const downloads = {
    async save({filename, data}) {
      const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data]));
      const a = document.createElement('a'); a.href = url; a.download = filename; document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  };

  const user = {
    canEdit: async () => { await ready; return isMod; },
    isOwner: async () => { await ready; return isMod; },
    me: async () => { await ready; return {name: session ? session.user.email : '', id: session ? session.user.id : ''}; }
  };

  window.claude = {use: async name => {
    await ready;
    if (name === 'db') return db;
    if (name === 'user') return user;
    if (name === 'assets') return isMod ? assets : null;
    if (name === 'downloads') return downloads;
    return null;
  }};

  /* ---- Connexion modérateur : petit bouton discret en bas à droite ---- */
  document.addEventListener('DOMContentLoaded', async () => {
    await ready;
    const css = 'position:fixed;right:10px;bottom:10px;z-index:9000;font:600 11px/1 system-ui;padding:7px 10px;border-radius:6px;cursor:pointer;opacity:.55;border:1.5px solid var(--line,#8a6fd6);background:var(--surface,#fff);color:var(--ink,#222)';
    const btn = document.createElement('button');
    btn.type = 'button'; btn.style.cssText = css;
    btn.textContent = session ? 'Déconnexion (' + session.user.email + ')' : 'Modérateur';
    btn.onmouseenter = () => { btn.style.opacity = '1'; }; btn.onmouseleave = () => { btn.style.opacity = '.55'; };
    // le site refait prévoit une place dans le menu ; sinon, petit bouton en bas à droite comme avant
    const slot = document.getElementById('authSlot');
    if (slot) { btn.style.cssText = ''; btn.onmouseenter = btn.onmouseleave = null; btn.textContent = session ? 'Déconnexion (' + session.user.email + ')' : 'Connexion modérateur'; slot.append(btn); } else document.body.append(btn);
    if (session) { btn.onclick = async () => { await sb.auth.signOut(); location.reload(); }; return; }
    const dlg = document.createElement('dialog');
    dlg.style.cssText = 'border:2px solid var(--line,#8a6fd6);border-radius:8px;padding:18px;background:var(--surface,#fff);color:var(--ink,#222);font:14px system-ui;width:min(340px,90vw)';
    dlg.innerHTML = '<form method="dialog" style="display:grid;gap:10px"><b>Connexion modérateur</b><input id="lgMail" type="email" placeholder="E-mail" autocomplete="username" required style="padding:8px;border:2px solid var(--line,#8a6fd6);border-radius:6px"><input id="lgPass" type="password" placeholder="Mot de passe" autocomplete="current-password" required style="padding:8px;border:2px solid var(--line,#8a6fd6);border-radius:6px"><span id="lgErr" style="color:#c0392b;min-height:1em"></span><span style="display:flex;gap:8px;justify-content:flex-end"><button type="button" id="lgCancel" style="padding:7px 12px">Annuler</button><button id="lgGo" style="padding:7px 12px;font-weight:700">Se connecter</button></span></form>';
    document.body.append(dlg);
    btn.onclick = () => dlg.showModal();
    dlg.querySelector('#lgCancel').onclick = () => dlg.close();
    dlg.querySelector('form').onsubmit = async ev => {
      ev.preventDefault();
      const err = dlg.querySelector('#lgErr'); err.textContent = '';
      const {error} = await sb.auth.signInWithPassword({email: dlg.querySelector('#lgMail').value.trim(), password: dlg.querySelector('#lgPass').value});
      if (error) { err.textContent = 'Connexion refusée : ' + error.message; return; }
      location.reload();
    };
  });
})();
