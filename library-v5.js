'use strict';

// DS Library V5 patch loader
(function(){
  function loadBase(){
    return new Promise((resolve,reject)=>{
      if (window.__DS_LIBRARY_V4_LOADED__) return resolve();
      const existing = Array.from(document.scripts).find(s=>/library-v4\.js(\?|$)/.test(s.src));
      if (existing) {
        if (existing.dataset.v5Observed) return resolve();
        existing.dataset.v5Observed = '1';
        existing.addEventListener('load', ()=>resolve(), {once:true});
        existing.addEventListener('error', ()=>reject(new Error('Base library failed to load')), {once:true});
        return;
      }
      const s = document.createElement('script');
      s.src = 'library-v4.js';
      s.defer = true;
      s.onload = ()=>{ window.__DS_LIBRARY_V4_LOADED__ = true; resolve(); };
      s.onerror = ()=>reject(new Error('Could not load library-v4.js'));
      document.head.appendChild(s);
    });
  }

  const ROM_DB = 'ds-app-studio-v1';
  const ROM_STORE = 'roms';
  let romCachePromise = null;

  function injectStyles(){
    if (document.getElementById('v5-clean-styles')) return;
    const style = document.createElement('style');
    style.id = 'v5-clean-styles';
    style.textContent = `
      .v5-clean-list{display:grid;gap:10px;margin:14px 0 20px}
      .v5-clean-card{display:flex;align-items:center;gap:12px;width:100%;padding:12px 14px;border-radius:16px;border:1px solid #30394b;background:#1a2130;color:#f5f7ff;text-align:left;cursor:pointer}
      .v5-clean-card:active{transform:scale(.99)}
      .v5-game-icon{width:52px;height:52px;border-radius:12px;flex:none;background:#0e1320;border:1px solid #3b465d;object-fit:cover;display:block}
      .v5-game-meta{min-width:0;display:flex;flex-direction:column;gap:2px;align-items:flex-start}
      .v5-game-title{font:700 16px/1.2 system-ui,-apple-system,sans-serif;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
      .v5-game-sub{font:12px/1.2 system-ui,-apple-system,sans-serif;color:#aeb8cc}
      .v5-hidden-original{display:none !important}
      .v5-quiet-copy{display:none !important}
      .v5-clean-shell{margin-top:10px}
      .v5-clean-shell + *{margin-top:0}
      @media (max-width: 480px){
        .v5-clean-card{padding:11px 12px;gap:10px}
        .v5-game-icon{width:46px;height:46px;border-radius:10px}
        .v5-game-title{font-size:15px}
      }
    `;
    document.head.appendChild(style);
  }

  function openDB(){
    return new Promise((resolve,reject)=>{
      const req = indexedDB.open(ROM_DB,1);
      req.onerror = ()=>reject(req.error);
      req.onsuccess = ()=>resolve(req.result);
      req.onupgradeneeded = ()=>{
        try{
          if (!req.result.objectStoreNames.contains(ROM_STORE)) req.result.createObjectStore(ROM_STORE);
        }catch{}
      };
    });
  }

  function txGetAll(store){
    return new Promise((resolve,reject)=>{
      try{
        const req = store.getAll ? store.getAll() : null;
        if (req) {
          req.onsuccess = ()=>resolve(req.result || []);
          req.onerror = ()=>reject(req.error);
          return;
        }
        const items=[];
        const cursor = store.openCursor();
        cursor.onerror = ()=>reject(cursor.error);
        cursor.onsuccess = ()=>{
          const c=cursor.result;
          if (!c) return resolve(items);
          items.push(c.value);
          c.continue();
        };
      }catch(err){ reject(err); }
    });
  }

  async function getRoms(){
    if (romCachePromise) return romCachePromise;
    romCachePromise = (async()=>{
      try{
        const db = await openDB();
        const tx = db.transaction(ROM_STORE,'readonly');
        const store = tx.objectStore(ROM_STORE);
        const values = await txGetAll(store);
        return values.filter(v=>v && typeof v.name === 'string' && /\.nds$/i.test(v.name));
      }catch(err){
        console.warn('V5 ROM lookup failed', err);
        return [];
      }
    })();
    return romCachePromise;
  }

  function fileBaseName(file){
    return String(file?.name || '').replace(/\.nds$/i,'').replace(/[_-]+/g,' ').trim();
  }

  function little32(dv,off){ return dv.getUint32(off,true); }
  function little16(dv,off){ return dv.getUint16(off,true); }

  function bgr555ToRgba(n){
    const r = (n & 0x1F) * 255 / 31;
    const g = ((n >> 5) & 0x1F) * 255 / 31;
    const b = ((n >> 10) & 0x1F) * 255 / 31;
    return [r|0,g|0,b|0,255];
  }

  function fallbackIcon(label){
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const x = c.getContext('2d');
    x.fillStyle = '#111827';
    x.fillRect(0,0,64,64);
    x.fillStyle = '#4f74d9';
    x.fillRect(4,4,56,56);
    x.fillStyle = '#fff';
    x.font = 'bold 24px system-ui';
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    x.fillText((label||'?').trim().charAt(0).toUpperCase() || '?', 32, 34);
    return c.toDataURL('image/png');
  }

  async function parseBannerInfo(file){
    try{
      const header = new DataView(await file.slice(0,0x8000).arrayBuffer());
      const bannerOffset = little32(header, 0x68);
      if (!bannerOffset || bannerOffset + 0x240 > header.byteLength) {
        return { title:fileBaseName(file), icon:fallbackIcon(fileBaseName(file)) };
      }
      const titleBytes = new Uint8Array(header.buffer, bannerOffset + 0x240, Math.min(256, header.byteLength - (bannerOffset + 0x240)));
      let title = '';
      try {
        title = new TextDecoder('utf-16le').decode(titleBytes).split('\0').map(s=>s.trim()).filter(Boolean)[0] || '';
      } catch {}
      title = title || fileBaseName(file);

      const bitmap = new Uint8Array(header.buffer, bannerOffset + 0x20, 512);
      const palette = [];
      for (let i=0;i<16;i++) palette.push(bgr555ToRgba(little16(header, bannerOffset + 0x220 + i*2)));
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 32;
      const ctx = canvas.getContext('2d');
      const img = ctx.createImageData(32,32);
      for (let tileY=0; tileY<4; tileY++) {
        for (let tileX=0; tileX<4; tileX++) {
          const tileIndex = tileY*4 + tileX;
          const base = tileIndex * 32;
          for (let py=0; py<8; py++) {
            for (let px=0; px<8; px+=2) {
              const byte = bitmap[base + py*4 + (px>>1)];
              const idxA = byte & 0x0F;
              const idxB = (byte >> 4) & 0x0F;
              const xA = tileX*8 + px;
              const xB = xA + 1;
              const y = tileY*8 + py;
              [[xA,idxA],[xB,idxB]].forEach(([x,pi])=>{
                const off = (y*32 + x) * 4;
                if (pi === 0) { img.data[off+3] = 0; return; }
                const [r,g,b,a] = palette[pi] || [255,255,255,255];
                img.data[off]=r; img.data[off+1]=g; img.data[off+2]=b; img.data[off+3]=a;
              });
            }
          }
        }
      }
      ctx.putImageData(img,0,0);
      const out = document.createElement('canvas');
      out.width = out.height = 64;
      const ox = out.getContext('2d');
      ox.imageSmoothingEnabled = false;
      ox.fillStyle = '#111827';
      ox.fillRect(0,0,64,64);
      ox.drawImage(canvas,0,0,64,64);
      return { title, icon: out.toDataURL('image/png') };
    } catch(err) {
      return { title:fileBaseName(file), icon:fallbackIcon(fileBaseName(file)) };
    }
  }

  async function romInfos(){
    const roms = await getRoms();
    const infos = await Promise.all(roms.map(async file=>{
      const info = await parseBannerInfo(file);
      return { file, ...info, base:fileBaseName(file) };
    }));
    return infos;
  }

  function isVisible(el){
    if (!el || !el.isConnected) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && el.offsetParent !== null;
  }

  const EXCLUDE_RE = /^(import|play game|continue playing|share|menu|home|back|quick save|quick load|load autosave|export|import save|remove|delete|close|save slot|load slot|library)$/i;

  function collectGameTargets(){
    const all = Array.from(document.querySelectorAll('main button, main a, main [role="button"]'));
    return all.filter(el=>{
      const txt = (el.textContent || '').trim().replace(/\s+/g,' ');
      if (!txt || txt.length > 80 || txt.length < 2) return false;
      if (EXCLUDE_RE.test(txt)) return false;
      if (el.closest('#player, #ds-menu, .playerbar, [hidden], details[open]')) return false;
      return isVisible(el);
    });
  }

  function bestMatch(title, infos){
    const norm = s=>String(s||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
    const t = norm(title);
    let exact = infos.find(i=>norm(i.title)===t || norm(i.base)===t);
    if (exact) return exact;
    let partial = infos.find(i=> t && (norm(i.title).includes(t) || norm(i.base).includes(t) || t.includes(norm(i.title)) || t.includes(norm(i.base))));
    return partial || null;
  }

  async function renderCleanLibrary(){
    const main = document.querySelector('main');
    if (!main) return;
    const targets = collectGameTargets();
    const importBtn = Array.from(main.querySelectorAll('button, a, label')).find(el=>/import/i.test((el.textContent||'').trim()));
    const homeTitle = Array.from(main.querySelectorAll('h1,h2')).find(el=>/library/i.test((el.textContent||'').trim()));

    const existing = document.getElementById('v5-clean-list');
    if (!targets.length) { if (existing) existing.hidden = true; return; }

    // Hide excess copy on the main library screen.
    Array.from(main.querySelectorAll('p, .small, footer, details, summary')).forEach(el=>{
      if (importBtn && (el === importBtn || importBtn.contains(el) || el.contains(importBtn))) return;
      if (el.closest('#v5-clean-list')) return;
      if (/saved games|play game|continue playing|save slot|quick save|quick load/i.test(el.textContent||'')) return;
      el.classList.add('v5-quiet-copy');
    });

    targets.forEach(el=>el.classList.add('v5-hidden-original'));

    let shell = existing;
    if (!shell) {
      shell = document.createElement('div');
      shell.id = 'v5-clean-list';
      shell.className = 'v5-clean-list v5-clean-shell';
      if (importBtn && importBtn.parentElement) {
        importBtn.parentElement.insertAdjacentElement('afterend', shell);
      } else if (homeTitle) {
        homeTitle.insertAdjacentElement('afterend', shell);
      } else {
        main.appendChild(shell);
      }
    }
    shell.hidden = false;
    shell.innerHTML = '';

    const infos = await romInfos();
    targets.forEach((target, idx)=>{
      const title = (target.textContent||'').trim().replace(/\s+/g,' ');
      const matched = bestMatch(title, infos);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'v5-clean-card';
      card.innerHTML = `
        <img class="v5-game-icon" alt="" src="${(matched && matched.icon) || fallbackIcon(title)}">
        <span class="v5-game-meta">
          <span class="v5-game-title">${escapeHtml(title)}</span>
          <span class="v5-game-sub">Open game</span>
        </span>`;
      card.addEventListener('click', ()=>target.click());
      shell.appendChild(card);
    });
  }

  function escapeHtml(s){
    return String(s).replace(/[&<>"']/g, c=>({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }

  function clearOnDetails(){
    const shell = document.getElementById('v5-clean-list');
    if (!shell) return;
    const maybeDetail = /play game|continue playing|saved games|quick save|quick load/i.test(document.body.textContent||'');
    // If there are no main-library targets, hide the custom list and restore copy.
    const targets = collectGameTargets();
    if (!targets.length && maybeDetail) shell.hidden = true;
  }

  function runEnhance(){
    injectStyles();
    renderCleanLibrary().then(clearOnDetails).catch(err=>console.warn('V5 render error', err));
  }

  let observer = null;
  function startObservers(){
    if (observer) return;
    observer = new MutationObserver(()=>{
      clearTimeout(observer._t);
      observer._t = setTimeout(runEnhance, 120);
    });
    observer.observe(document.body || document.documentElement, {childList:true, subtree:true, attributes:true});
    runEnhance();
    window.addEventListener('pageshow', runEnhance);
    window.addEventListener('focus', runEnhance);
  }

  loadBase().then(()=>{
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startObservers, {once:true});
    } else startObservers();
  }).catch(err=>console.error(err));
})();
