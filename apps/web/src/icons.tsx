/** Stroke icons, drawn on a 24px grid and coloured by `currentColor`. */
const PATHS: Record<string, string[]> = {
  home: ['M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z'],
  approvals: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'm8 12 3 3 5-6'],
  me: ['M12 3.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8z', 'M4 21c0-4 3.6-7 8-7s8 3 8 7'],
  sales: ['M3 17l6-6 4 4 8-8', 'M15 7h6v6'],
  engineering: ['m12 3 9 5-9 5-9-5z', 'm3 13 9 5 9-5'],
  purchasing: [
    'M9 18.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z',
    'M18 18.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z',
    'M2 3h3l2.5 12h11l2-8H6',
  ],
  stores: ['M3 7l9-4 9 4v10l-9 4-9-4z', 'M3 7l9 4 9-4M12 11v10'],
  projects: [
    'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
    'M9 4v16M15 4v10',
  ],
  finance: [
    'M4 6h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z',
    'M12 9.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  ],
  people: [
    'M9 4.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
    'M2 20c0-3.5 3-6 7-6s7 2.5 7 6',
    'M16 4a3.5 3.5 0 0 1 0 7M22 20c0-3-2-5-5-5.8',
  ],
  service: [
    'M4 14v-2a8 8 0 0 1 16 0v2',
    'M3.5 14h2a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-2A1.5 1.5 0 0 1 2 18.5v-3A1.5 1.5 0 0 1 3.5 14z',
    'M18.5 14h2a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-2a1.5 1.5 0 0 1-1.5-1.5v-3a1.5 1.5 0 0 1 1.5-1.5z',
  ],
  maintenance: [
    'M14.5 6.5a4 4 0 0 0-5.3 5.3L3 18l3 3 6.2-6.2a4 4 0 0 0 5.3-5.3l-2.5 2.5-2.5-.5-.5-2.5z',
  ],
  governance: ['M12 3 4 6v6c0 4.5 3.4 8 8 9 4.6-1 8-4.5 8-9V6z', 'm9 12 2 2 4-4'],
  admin: [
    'M4 6h10M4 12h4M12 12h8M4 18h12',
    'M16 4a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
    'M10 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
    'M18 16a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  ],
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'm20 20-4-4'],
  moon: ['M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z'],
  sun: [
    'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
    'M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  ],
  menu: ['M4 6h16M4 12h16M4 18h16'],
  collapse: ['M15 6l-6 6 6 6'],
  expand: ['M9 6l6 6-6 6'],
  check: ['m5 12 5 5 9-10'],
  x: ['M6 6l12 12M18 6 6 18'],
  undo: ['M9 14 4 9l5-5', 'M4 9h10a6 6 0 0 1 0 12h-3'],
  logout: ['M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3', 'M10 8l-4 4 4 4M6 12h10'],
  doc: ['M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M14 3v5h5'],
  arrow: ['M5 12h14M13 6l6 6-6 6'],
  download: ['M12 4v11', 'm7 10 5 5 5-5', 'M5 20h14'],
  upload: ['M12 20V9', 'm7 14 5-5 5 5', 'M5 4h14'],
  filter: ['M4 5h16l-6 8v5l-4 2v-7z'],
  columns: ['M4 4h16v16H4z', 'M10 4v16M16 4v16'],
  group: ['M4 6h16M8 12h12M8 18h12', 'M4 12h.01M4 18h.01'],
  sort: ['M8 4v16M4 8l4-4 4 4', 'M16 20V4M20 16l-4 4-4-4'],
  star: ['m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.6l6.2-.9z'],
  plus: ['M12 5v14M5 12h14'],
  bell: ['M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9z', 'M10 20a2 2 0 0 0 4 0'],
  chat: ['M4 5h16v11H9l-5 4z'],
  share: [
    'M8 12a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zM21 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zM21 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z',
    'm7.7 10.8 8.6-3.6M7.7 13.2l8.6 3.6',
  ],
  density: ['M4 6h16M4 10h16M4 14h16M4 18h16'],
  sparkle: [
    'M12 3v4M12 17v4M3 12h4M17 12h4',
    'm6 6 2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18',
  ],
  grid: ['M4 4h16v16H4z', 'M4 10h16M4 16h16M10 4v16M16 4v16'],
  link: [
    'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1',
    'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  ],
};

export type IconName = keyof typeof PATHS;

export function Icon({
  name,
  size = 18,
  className,
}: {
  name: IconName;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {PATHS[name]!.map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  );
}
