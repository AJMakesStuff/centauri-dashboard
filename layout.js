// Edit mode: drag the dashboard panels between the two columns. Only available outside fullscreen.
(() => {
  const KEY = 'centauriPanelLayout';
  const shell = document.querySelector('.shell');
  const columns = document.getElementById('layoutColumns');
  const button = document.getElementById('editLayoutButton');
  const bar = document.getElementById('editBar');
  if (!shell || !columns || !button) return;
  const cols = { left: columns.querySelector('[data-col="left"]'), main: columns.querySelector('[data-col="main"]'), side: columns.querySelector('[data-col="side"]') };
  const panels = [...columns.querySelectorAll('.panel')];
  const defaults = {};
  for (const [name, col] of Object.entries(cols)) defaults[name] = [...col.querySelectorAll(':scope > .panel')].map(p => p.id);
  const byId = id => panels.find(p => p.id === id);

  const read = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } };
  const write = layout => { try { layout ? localStorage.setItem(KEY, JSON.stringify(layout)) : localStorage.removeItem(KEY); } catch { /* storage unavailable */ } };
  const current = () => Object.fromEntries(Object.entries(cols).map(([n, c]) => [n, [...c.querySelectorAll(':scope > .panel')].map(p => p.id)]));
  const apply = layout => {
    const seen = new Set();
    for (const name of Object.keys(cols)) {
      for (const id of Array.isArray(layout?.[name]) ? layout[name] : []) {
        const panel = byId(id);
        if (!panel || seen.has(id)) continue;
        seen.add(id); cols[name].append(panel);
      }
    }
    // Any panel the saved layout does not mention goes back to its default column.
    for (const [name, ids] of Object.entries(defaults)) for (const id of ids) if (!seen.has(id)) cols[name].append(byId(id));
  };
  apply(read());

  const canEdit = () => !document.fullscreenElement && !shell.classList.contains('both-view') && matchMedia('(min-width: 1000px)').matches;
  let dragged = null;
  const clearMarks = () => {
    for (const el of columns.querySelectorAll('.drop-before, .drop-after, .drop-into')) el.classList.remove('drop-before', 'drop-after', 'drop-into');
  };
  const setEditing = on => {
    on = on && canEdit();
    shell.classList.toggle('editing', on);
    columns.classList.toggle('editing-cols', on);
    button.setAttribute('aria-pressed', String(on));
    button.querySelector('span').textContent = on ? 'Done' : 'Edit layout';
    bar.hidden = !on;
    for (const p of panels) p.draggable = on;
    if (!on) { dragged = null; clearMarks(); }
  };
  button.addEventListener('click', () => setEditing(!shell.classList.contains('editing')));
  document.getElementById('resetLayout').addEventListener('click', () => { write(null); apply(null); });
  // Leaving the normal view (fullscreen, a narrow window) always ends edit mode.
  document.addEventListener('fullscreenchange', () => setEditing(false));
  matchMedia('(min-width: 1000px)').addEventListener('change', () => { if (!canEdit()) setEditing(false); });
  addEventListener('keydown', e => { if (e.key === 'Escape' && shell.classList.contains('editing')) setEditing(false); });

  // Panels slide to their new spots (FLIP) whenever the dragged panel is moved in the DOM.
  // While editing, a replay panel that has no replay yet is shown as a placeholder, so it counts as present.
  const present = p => !p.hidden || shell.classList.contains('editing');
  const visible = () => panels.filter(p => present(p) && p.offsetParent !== null);
  const moveLive = place => {
    const list = visible(), before = new Map(list.map(p => [p, p.getBoundingClientRect()]));
    place();
    for (const p of list) {
      if (p === dragged) continue;
      const a = before.get(p), b = p.getBoundingClientRect(), dx = a.left - b.left, dy = a.top - b.top;
      if (dx || dy) p.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.22, 1, .36, 1)' });
    }
    lockUntil = performance.now() + 140;
  };
  let lockUntil = 0, snapshot = null, dropped = false;

  columns.addEventListener('dragstart', e => {
    const panel = e.target.closest?.('.panel');
    if (!shell.classList.contains('editing') || !panel || e.target !== panel) { e.preventDefault(); return; }
    dragged = panel; snapshot = current(); dropped = false;
    shell.classList.add('sorting');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', panel.id);
    requestAnimationFrame(() => panel.classList.add('dragging'));
  });
  columns.addEventListener('dragend', () => {
    // A drag that ended outside a drop target is cancelled: put everything back.
    if (!dropped && snapshot) apply(snapshot);
    dragged?.classList.remove('dragging'); dragged = null; snapshot = null;
    shell.classList.remove('sorting'); clearMarks();
  });
  // Placement is decided from the pointer position alone (never from whatever element is under it), so a panel
  // can be dropped anywhere on the page: the nearest column wins and the Y position picks the slot.
  const nearestColumn = x => {
    let best = null, bestDistance = Infinity;
    for (const col of Object.values(cols)) {
      if (!col.getClientRects().length) continue;
      const r = col.getBoundingClientRect(), distance = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
      if (distance < bestDistance) { best = col; bestDistance = distance; }
    }
    return best;
  };
  const visibleIn = (col, except) => [...col.querySelectorAll(':scope > .panel')].filter(p => p !== except && present(p));
  const place = (x, y) => {
    const col = nearestColumn(x);
    if (!col) return;
    // Midpoints are taken without the dragged panel, so the answer does not flip as the others shuffle around.
    const others = visibleIn(col, dragged);
    const ref = others.find(p => { const r = p.getBoundingClientRect(); return y < r.top + r.height / 2; }) || null;
    const wanted = ref ? [...others.slice(0, others.indexOf(ref)), dragged, ...others.slice(others.indexOf(ref))] : [...others, dragged];
    const now = visibleIn(col);
    if (dragged.parentElement === col && wanted.length === now.length && wanted.every((p, i) => p === now[i])) return;
    moveLive(() => ref ? col.insertBefore(dragged, ref) : col.append(dragged));
  };
  const autoScroll = y => {
    const edge = 90, step = 14;
    if (y < edge) scrollBy(0, -step * (1 - Math.max(y, 0) / edge) - 2);
    else if (y > innerHeight - edge) scrollBy(0, step * (1 - Math.max(innerHeight - y, 0) / edge) + 2);
  };
  document.addEventListener('dragover', e => {
    if (!dragged) return;
    e.preventDefault();                       // the whole page is a valid drop zone, so a release never cancels
    e.dataTransfer.dropEffect = 'move';
    autoScroll(e.clientY);
    if (performance.now() >= lockUntil) place(e.clientX, e.clientY);
  });
  document.addEventListener('drop', e => {
    if (!dragged) return;
    e.preventDefault();
    dropped = true;
    write(current());
  });
})();
