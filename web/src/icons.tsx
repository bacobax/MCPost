/** The app's icons, drawn inline: the content policy allows no `data:` images and no icon CDN. */
const PATHS = {
  inbox: 'M3 13h5l1.5 3h5L16 13h5M5.5 5h13L21 13v6H3v-6z',
  thread: 'M4 5h12v9H9l-5 4zM16 9h4v9l-4-3h-6v-1',
  drafts: 'M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16zM14 6l4 4',
  mailboxes: 'M3 6h18v12H3zM3 7l9 7 9-7',
  contacts: 'M12 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM4.5 20a7.5 7.5 0 0 1 15 0',
  key: 'M14.5 4a5.5 5.5 0 1 1-5 7.8L4 17.3V20h3v-2h2v-2h2l1.2-1.2M15.5 8.5h.01',
  search: 'M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM16 16l4.5 4.5',
  refresh: 'M20 11a8 8 0 0 0-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16M20 20v-4h-4',
  reply: 'M9 7 4 12l5 5M4 12h9a7 7 0 0 1 7 7',
  archive: 'M3 5h18v4H3zM5 9v10h14V9M9.5 13h5',
  trash: 'M4 7h16M10 7V4h4v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
  bookmark: 'M6 4h12v16l-6-4-6 4z',
  open: 'M3 10l9-6 9 6v10H3zM3 10l9 6 9-6',
  unread: 'M3 6h11M3 6v12h18v-7M3 7l9 7 4-3M18.5 3.5a3 3 0 1 1 0 6 3 3 0 0 1 0-6z',
  clip: 'M20 11.5 12 19.5a5 5 0 0 1-7-7l8.5-8.5a3.4 3.4 0 0 1 4.8 4.8L10 17.2a1.7 1.7 0 0 1-2.4-2.4l7.6-7.6',
  download: 'M12 4v11M7 11l5 5 5-5M5 20h14',
  back: 'M15 5l-7 7 7 7',
  chevron: 'M6 9l6 6 6-6',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6 6 18',
  signout: 'M10 4H5v16h5M15 8l4 4-4 4M19 12H9',
  send: 'M4 11.5 20 4l-6 16-3-7zM11 13l9-9',
  check: 'M5 12.5 10 17l9-10',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  pause: 'M8 5v14M16 5v14',
  play: 'M7 5l12 7-12 7z',
  alert: 'M12 4 2.5 20h19zM12 10v5M12 17.5v.01',
  clock: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM12 7v5l3.5 2',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The mark: an envelope whose flap is left open on one side — drafted, not yet sealed. */
export function Mark({ size = 28 }: { size?: number }) {
  return (
    <svg className="mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect x="2" y="6" width="28" height="20" rx="3" fill="#f4f5fa" />
      <path d="M4 9l12 10L28 9" fill="none" stroke="#141a2c" strokeWidth="2.4" strokeLinejoin="round" />
      <circle cx="26" cy="8" r="5.5" fill="#f4b942" stroke="#10152a" strokeWidth="2" />
    </svg>
  );
}
