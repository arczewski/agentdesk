// Hand-drawn 24×24 line icons (stroke = currentColor). No icon library.

const P = {
  files: ['M9 3h6l4 4v10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M15 3v4h4', 'M4 8v11a2 2 0 0 0 2 2h8'],
  file: ['M13 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z', 'M13 3v6h6'],
  filePlus: ['M13 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z', 'M13 3v6h6', 'M12 12v6', 'M9 15h6'],
  folder: ['M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z'],
  folderPlus: ['M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z', 'M12 10v6', 'M9 13h6'],
  search: ['M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z', 'M20 20l-4.8-4.8'],
  branch: ['M6 3.5v11', 'M6 20.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4z', 'M18 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4z', 'M18 9c0 4.5-3 6-7.5 6.5-2.4.3-3.7 1-4.5 2'],
  review: ['M4.5 4.5h15a1.5 1.5 0 0 1 1.5 1.5v9.5a1.5 1.5 0 0 1-1.5 1.5H11l-4.5 3.5V17h-2A1.5 1.5 0 0 1 3 15.5V6a1.5 1.5 0 0 1 1.5-1.5z', 'M8 9.5h8', 'M8 12.5h5'],
  commentOff: ['M4.5 4.5h15a1.5 1.5 0 0 1 1.5 1.5v9.5a1.5 1.5 0 0 1-1.5 1.5H11l-4.5 3.5V17h-2A1.5 1.5 0 0 1 3 15.5V6a1.5 1.5 0 0 1 1.5-1.5z', 'M3 3l18 18'],
  commentPlus: ['M4.5 4.5h15a1.5 1.5 0 0 1 1.5 1.5v9.5a1.5 1.5 0 0 1-1.5 1.5H11l-4.5 3.5V17h-2A1.5 1.5 0 0 1 3 15.5V6a1.5 1.5 0 0 1 1.5-1.5z', 'M12 8v6', 'M9 11h6'],
  history: ['M12 21a9 9 0 1 0-8.5-6', 'M3 20v-5h5', 'M12 7.5V12l3 2'],
  compass: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M15.5 8.5l-2 5-5 2 2-5z'],
  settings: ['M4 7h9', 'M18 7h2', 'M4 17h3', 'M12 17h8', 'M15.5 9.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M9.5 19.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z'],
  plus: ['M12 5v14', 'M5 12h14'],
  minus: ['M5 12h14'],
  refresh: ['M20 11.5A8 8 0 1 0 17.7 17', 'M20 4.5v7h-7'],
  more: ['M6 12h.01', 'M12 12h.01', 'M18 12h.01'],
  x: ['M6.5 6.5l11 11', 'M17.5 6.5l-11 11'],
  chevronRight: ['M9.5 6l6 6-6 6'],
  listFlat: ['M8 6h12', 'M8 12h12', 'M8 18h12', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
  chevronLeft: ['M14.5 6l-6 6 6 6'],
  push: ['M12 15V4', 'M7.5 8.5L12 4l4.5 4.5', 'M5 15v3.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V15'],
  mergeRequest: ['M7 7.5v9', 'M7 7.5a2.25 2.25 0 1 0 0-.01', 'M7 21a2.25 2.25 0 1 0 0-.01', 'M17 21a2.25 2.25 0 1 0 0-.01', 'M17 16.5V10a3 3 0 0 0-3-3h-4', 'M12 4.5L9.5 7l2.5 2.5'],
  chevronDown: ['M6 9.5l6 6 6-6'],
  chevronUp: ['M6 14.5l6-6 6 6'],
  play: ['M7.5 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L8.7 4.5a.8.8 0 0 0-1.2.7z'],
  pencil: ['M4 20h4L19.2 8.8a2 2 0 0 0 0-2.8L18 4.8a2 2 0 0 0-2.8 0L4 16z', 'M13.5 6.5l4 4'],
  zap: ['M13 2.5L4.5 13.5H11l-1 8 8.5-11H12z'],
  sparkles: ['M11 3.5l1.7 4.8 4.8 1.7-4.8 1.7L11 16.5l-1.7-4.8L4.5 10l4.8-1.7z', 'M18.5 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z'],
  terminal: ['M5 4.5h14A1.5 1.5 0 0 1 20.5 6v12a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 18V6A1.5 1.5 0 0 1 5 4.5z', 'M7.5 9.5l3 2.5-3 2.5', 'M13 15h3.5'],
  stop: ['M8 7h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z'],
  arrowUp: ['M12 19V5', 'M6.5 10.5L12 5l5.5 5.5'],
  arrowDown: ['M12 5v14', 'M6.5 13.5L12 19l5.5-5.5'],
  trash: ['M4 7h16', 'M9.5 7V4.5h5V7', 'M6.5 7l.9 12a1.5 1.5 0 0 0 1.5 1.4h6.2a1.5 1.5 0 0 0 1.5-1.4l.9-12', 'M10 11v6', 'M14 11v6'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  undo: ['M9 14.5L4 9.5l5-5', 'M4 9.5h10.5a5.5 5.5 0 0 1 0 11H11'],
  external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10'],
  layers: ['M12 3.5l9 5-9 5-9-5z', 'M3 13l9 5 9-5'],
  collapse: ['M8 4.5l4 4 4-4', 'M8 19.5l4-4 4 4', 'M4 12h16'],
  expand: ['M8 8.5l4-4 4 4', 'M8 15.5l4 4 4-4', 'M4 12h16'],
  eraser: ['M8 20h12', 'M4.6 15.4l9-9a2 2 0 0 1 2.8 0l2.2 2.2a2 2 0 0 1 0 2.8L11 19H8.2z', 'M9 11l5 5'],
  download: ['M12 4v11', 'M7 10.5l5 5 5-5', 'M5 20h14'],
  diff: ['M12 4v8', 'M8 8h8', 'M8 18h8', 'M5 3.5h14v17H5z'],
  graph: ['M6 5v14', 'M6 7a2 2 0 1 0 0-.01', 'M18 7a2 2 0 1 0 0-.01', 'M6 17a2 2 0 1 0 0-.01', 'M18 9v1a4 4 0 0 1-4 4H6'],
  dot: ['M12 12h.01'],
  splitRight: ['M4.5 4.5h15a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18V6a1.5 1.5 0 0 1 1.5-1.5z', 'M12 4.5v15'],
  splitDown: ['M4.5 4.5h15a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18V6a1.5 1.5 0 0 1 1.5-1.5z', 'M3 12h18'],
  commit: ['M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M3 12h5.5', 'M15.5 12H21'],
  sidebarFold: ['M4.5 4.5h15a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18V6a1.5 1.5 0 0 1 1.5-1.5z', 'M9 4.5v15', 'M16 9.5L13.5 12l2.5 2.5'],
  alert: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
};

const NS = 'http://www.w3.org/2000/svg';

/** icon('search', 16) → <svg> element */
export function icon(name, size = 16, cls = '') {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', name === 'more' || name === 'dot' ? '3' : '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `ic ${cls}`.trim());
  for (const d of P[name] || P.dot) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}
