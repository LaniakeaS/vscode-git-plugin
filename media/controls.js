const iconPaths = {
  hide: 'M14 5l-7 7 7 7',
  show: 'M9 5l7 7-7 7',
  add: 'M12 4v16M4 12h16',
  update: 'M18 4v7a5 5 0 0 1-5 5H5m5-5-5 5 5 5',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  compare: 'M3 4h18v16H3zM12 4v16M5.5 12h4m5 0h4m-2-2v4',
  fetch: 'M12 3v13m-5-5 5 5 5-5M5 17v4h14v-4',
  star: 'm12 3 2.7 5.6 6.3.9-4.5 4.4 1 6.2-5.5-3-5.5 3 1-6.2L3 9.5l6.3-.9Z',
  target: 'M12 3v5m0 8v5M3 12h5m8 0h5m-2 0a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  settings: 'M10 3h4l.7 2.6 2 .9 2.4-1.3 2 3.5-1.9 1.9v2.3l1.9 1.9-2 3.5-2.4-1.3-2 .9L14 21h-4l-.7-3.1-2-.9-2.4 1.3-2-3.5 1.9-1.9v-2.3L2.9 8.7l2-3.5 2.4 1.3 2-.9zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  expand: 'm7 9 5-5 5 5M7 15l5 5 5-5',
  collapse: 'm7 5 5 5 5-5M7 19l5-5 5 5',
  index: 'M9 6l9 6-9 6zM21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  refresh: 'M19 8a8 8 0 0 0-13-2L3 9m0-5v5h5m-3 7a8 8 0 0 0 13 2l3-3m0 5v-5h-5',
  cherry: 'M12 15c0-5 2-8 5-11m0 11c0-4-1-6-2-8m3-3c2 0 3-1 3-2M13 17a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm8 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  eye: 'M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  search: 'M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0Zm-1 5 5 5',
  graph: 'M6 5v14m0-8h5c4 0 6 2 6 6v2M8 4a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm11 16a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  branch: 'M6 5v14m0-6h5c4 0 6-2 6-6V5',
  folder: 'M3 7h7l2 2h9v11H3Zm0 0V5h7l2 2h8v2',
  tag: 'M3 12l9-9h7l2 2v7l-9 9Zm14-4h.01'
};

function icon(name) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', iconPaths[name]);
  svg.append(path);
  return svg;
}

// Returns separate group and leaf entries because a remote prefix can itself name a ref.
function groupRefs(refs, byDirectory, remote) {
  const tree = { folders: new Map(), items: [] };
  for (const ref of refs) {
    const parts = ref.name.split('/');
    const directoryCount = byDirectory ? parts.length - 1 : remote ? Math.min(1, parts.length - 1) : 0;
    let folder = tree;
    for (const segment of parts.slice(0, directoryCount)) {
      if (!folder.folders.has(segment)) folder.folders.set(segment, { folders: new Map(), items: [] });
      folder = folder.folders.get(segment);
    }
    folder.items.push({ ref, label: parts.slice(directoryCount).join('/') });
  }
  return tree;
}

if (typeof module !== 'undefined') module.exports = { groupRefs };
