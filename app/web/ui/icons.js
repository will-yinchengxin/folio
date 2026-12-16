const paths = {
  sidebar: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M9 4v16',
  panel: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M15 4v16',
  folder: 'M3 18V6q0-2 2-2h5l2 2h7q2 0 2 2v10q0 2-2 2H5q-2 0-2-2ZM3 9h18',
  open: 'M3 18V6q0-2 2-2h5l2 2h6q2 0 2 2M3 18l3-8h16l-3 10H5q-2 0-2-2Z',
  folderPlus: 'M3 18V6q0-2 2-2h5l2 2h7q2 0 2 2v10q0 2-2 2H5q-2 0-2-2ZM12 10v6m-3-3h6',
  mount: 'M3 18V6q0-2 2-2h5l2 2h7q2 0 2 2v3M3 9h18M3 18q0 2 2 2h6M18 14v8m-4-4h8',
  eject: 'M3 16 12 4l9 12ZM4 20h16',
  file: 'M5 4q0-2 2-2h7l5 5v13q0 2-2 2H7q-2 0-2-2ZM14 2v6h5M9 12h6m-6 4h5',
  newFile: 'M5 4q0-2 2-2h7l5 5v13q0 2-2 2H7q-2 0-2-2ZM14 2v6h5M12 11v6m-3-3h6',
  markdown: 'M3 18V6h18v12ZM6 15V9l3 3 3-3v6m5-6v6m-2-2 2 2 2-2',
  stack: 'm3 7 9-4 9 4-9 4ZM3 12l9 4 9-4M3 17l9 4 9-4',
  star: 'm12 2 3 6.5 7 1-5 5 1.2 7L12 18l-6.2 3.5L7 14.5l-5-5 7-1Z',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5',
  filter: 'M3 6h18M6 12h12m-9 6h6',
  split: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M12 4v16M6 9h3m-3 4h2',
  code: 'm7 7-5 5 5 5m10-10 5 5-5 5m-3-14-4 18',
  book: 'M12 6C9 4 5 4 2 5v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-3-1-7-1-10 1Zm0 0v14',
  outline: 'M4 5h1m4 0h11M4 12h1m4 0h11M4 19h1m4 0h11',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  history: 'M3 4v6h6M3 10a9 9 0 1 1 2 8m7-11v5l3 2',
  diff: 'M6 3v8M2 7h8m4 10h8M20 4 4 20',
  copy: 'M9 9h12v12H9zM15 5V3H3v12h2',
  check: 'm4 12 5 5L20 6',
  synced: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM8 12l3 3 5-6',
  edit: 'm4 16 13-13 4 4-13 13-5 1ZM14 6l4 4',
  append: 'M4 5h16M4 11h10M4 17h6m8-3v8m-4-4h8',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7',
  drag: 'M9 5v.3m6-.3v.3M9 12v.3m6-.3v.3M9 19v.3m6-.3v.3',
  external: 'M13 4h7v7M20 4 10 14M9 5H5q-2 0-2 2v12q0 2 2 2h12q2 0 2-2v-4',
  link: 'M10 14l4-4m-5 0 5-5a4 4 0 0 1 6 6l-4 4m-1-1-5 5a4 4 0 0 1-6-6l4-4',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  moon: 'M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z',
  auto: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 3v18a9 9 0 0 0 0-18Z',
  plus: 'M5 12h14M12 5v14',
  settings: 'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z',
  close: 'M6 6l12 12M6 18 18 6',
  more: 'M5 12h.2m6.8 0h.2m6.8 0h.2',
  back: 'M20 12H4m7-7-7 7 7 7',
  right: 'm9 6 6 6-6 6',
  down: 'm6 9 6 6 6-6',
  up: 'm6 15 6-6 6 6',
  refresh: 'M21 3v6h-6M3 21v-6h6M4 9a8.5 8.5 0 0 1 16-1m0 7a8.5 8.5 0 0 1-16 1',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  terminal: 'm4 6 6 6-6 6m9 0h7',
  heading: 'M5 4v16M19 4v16M5 12h14',
  rule: 'M3 12h18',
  task: 'M20 12v8H4V4h11M8 11l4 4 9-10',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 11v5m0-9v.5',
  warning: 'm12 3 10 17H2ZM12 9v4m0 3v.5',
  tip: 'M9 17c0-4-4-4-4-8a7 7 0 1 1 14 0c0 4-4 4-4 8ZM10 21h4',
  lock: 'M5 10h14v11H5ZM8 10V7a4 4 0 0 1 8 0v3m-4 4v3',
}

function svg(name, props) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name)
  for (const [key, value] of Object.entries(props)) node.setAttribute(key, value)
  return node
}

export function icon(name, size = 17) {
  const root = svg('svg', {
    width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true',
    fill: 'none', stroke: 'currentColor', 'stroke-width': 1.65,
    'stroke-linejoin': 'round', 'stroke-linecap': 'round', class: 'icon icon-' + name,
  })
  if (name === 'logo') {
    root.append(svg('path', { d: 'M3 6 16 2l5 5v13L8 23l-5-3Z', fill: 'currentColor', stroke: 'none' }),
      svg('path', { d: 'M16 2v6l5-1M7 8v12', stroke: 'var(--bg-sidebar)', 'stroke-width': 1.3 }))
  } else root.append(svg('path', { d: paths[name] }))
  return root
}

// A small two-ink landscape printed in the page margin.
export function landscape() {
  const root = svg('svg', { class: 'landscape', viewBox: '0 0 240 96', 'aria-hidden': 'true' })
  root.append(svg('circle', { cx: 160, cy: 31, r: 19, fill: 'var(--accent)', opacity: .78 }))
  const ridges = [
    'M8 77 40 67 61 53 78 48 101 32 106 33 119 42 126 43 143 55 169 58 189 67 222 77',
    'M18 82 43 73 67 69 84 61 101 59 126 47 133 48 143 42 157 51 173 54 199 70 231 83',
    'M3 85 38 80 56 72 68 72 78 67 88 66 106 60 128 65 145 72 168 79 201 85',
    'M62 89 97 85 137 74 155 70 183 57 193 58 208 69 219 75 239 84',
  ]
  ridges.forEach((d, i) => root.append(svg('path', {
    d: d + ' Q123 94 8 86Z', fill: 'currentColor', opacity: .055 + i * .032,
  }), svg('path', { d, stroke: 'currentColor', fill: 'none', opacity: .22, 'stroke-width': .7 })))
  root.append(svg('path', {
    d: 'M132 24h28m-12 3h54M39 42h36M69 22q5-1 7 3 2-5 8-5M49 30q4 0 6 3 1-3 4-4M90 13q3 0 5 2 2-3 5-3M36 88h85m12 0h71m-96 4h57',
    stroke: 'currentColor', 'stroke-width': 1, fill: 'none', opacity: .54,
  }))
  return root
}
