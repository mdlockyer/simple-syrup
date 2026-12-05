/**
 * Glyphs the first-run screen needs that the shared icon set does not have, drawn on the same
 * 16px grid with 1.6px round strokes. The drop is Simple Syrup's mark (standard cut).
 */

import type { ReactNode } from 'react'

const DROP_MARK_PATH =
  'M60 10C60 10 24 52 24 77A36 36 0 0 0 96 77C96 52 60 10 60 10ZM47.37 63.42L59.37 74.42A3.5 3.5 0 0 1 59.37 79.58L47.37 90.58A3.5 3.5 0 0 1 42.63 85.42L51.82 77L42.63 68.58A3.5 3.5 0 0 1 47.37 63.42ZM63 86.5H77A3.5 3.5 0 0 1 77 93.5H63A3.5 3.5 0 0 1 63 86.5Z'

export const DropMark = ({ className }: { readonly className?: string }) => (
  <svg className={className} viewBox="0 0 120 120" fill="none" aria-hidden="true" focusable="false">
    <path d={DROP_MARK_PATH} fillRule="evenodd" fill="currentColor" />
  </svg>
)

const Stroke16 = ({
  children,
  width = 1.6,
}: {
  readonly children: ReactNode
  readonly width?: number
}) => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={width}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    {children}
  </svg>
)

export const ArrowRightIcon = () => (
  <Stroke16 width={1.8}>
    <path d="M3.5 8h9M9 4.5L12.5 8 9 11.5" />
  </Stroke16>
)

export const ArrowLeftIcon = () => (
  <Stroke16>
    <path d="M12.25 8H3.75M7.25 4.5L3.75 8l3.5 3.5" />
  </Stroke16>
)

/**
 * Tile glyphs for the other ways grid, drawn for 32px on a 24px grid, so their strokes sit near
 * the weight of the provider marks beside them.
 */
const Stroke24 = ({ children }: { readonly children: ReactNode }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.6}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    {children}
  </svg>
)

export const KeyTileIcon = () => (
  <Stroke24>
    <circle cx="8" cy="15.5" r="4" />
    <path d="M10.9 12.6L19.5 4M16.5 7l2.5 2.5M14 9.5l2 2" />
  </Stroke24>
)

/** A server running on this machine (Ollama, LM Studio): the machine itself. */
export const MachineTileIcon = () => (
  <Stroke24>
    <rect x="3.5" y="4.5" width="17" height="12" rx="2.25" />
    <path d="M8.5 20h7M12 16.5V20" />
  </Stroke24>
)

/** A local or custom server anywhere: a rack of two units. */
export const ServerTileIcon = () => (
  <Stroke24>
    <rect x="4" y="4" width="16" height="7" rx="2" />
    <rect x="4" y="13" width="16" height="7" rx="2" />
    <path d="M8 7.5h.01M8 16.5h.01" />
  </Stroke24>
)

export const AlertIcon = () => (
  <Stroke16>
    <circle cx="8" cy="8" r="6" />
    <path d="M8 5.25v3.25M8 11h.01" />
  </Stroke16>
)
