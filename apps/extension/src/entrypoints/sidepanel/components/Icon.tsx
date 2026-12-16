/** The panel's few line icons, inline so nothing is loaded. Decorative: the text beside them carries the meaning. */

import type { JSX } from 'react'

const PATHS = {
  workflows: <path d="M4 6h16M4 12h16M4 18h10" />,
  activity: <path d="M3 12h4l3-8 4 16 3-8h4" />,
  settings: (
    <>
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  next: <path d="m9 5 7 7-7 7" />,
  back: <path d="m15 5-7 7 7 7" />,
  help: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.7.4-1.1.9-1.1 1.8M12 16.8v.1" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  mail: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3 7 9 6 9-6" />
    </>
  ),
  edit: <path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4" />,
  rename: <path d="M5 6h14M12 6v13M9 19h6" />,
  check: <path d="M4 12.5 9.5 18 20 6.5" />,
  history: <path d="M4 5v5h5M4.5 10A8 8 0 1 1 4 13M12 8v4l3 2" />,
  trash: <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />,
  account: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 20c1-4 4-6 8-6s7 2 8 6" />
    </>
  ),
  open: <path d="M9 5H5v14h14v-4M13 4h7v7M20 4l-9 9" />,
  pointer: <path d="m5 4 14 6-6 2.5L10 19z" />,
  download: <path d="M12 4v11M7 11l5 5 5-5M5 20h14" />,
  read: <path d="M5 6h14M5 10h14M5 14h9M5 18h6" />,
  filter: <path d="M4 5h16l-6 8v6l-4-2v-4z" />,
  table: <path d="M4 5h16v14H4zM4 10h16M4 14.5h16M10 10v9" />,
  repeat: <path d="M5 11a6 6 0 0 1 6-5h8M16 3l3 3-3 3M19 13a6 6 0 0 1-6 5H5M8 21l-3-3 3-3" />,
  undo: <path d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  file: <path d="M6 3h8l4 4v14H6zM14 3v4h4" />,
  record: (
    <>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="3.5" fill="currentColor" />
    </>
  ),
} satisfies Record<string, JSX.Element>

export type IconName = keyof typeof PATHS

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {PATHS[name]}
    </svg>
  )
}
