/**
 * Geometry for the attachment preview: where the open preview sits in the window, which part of
 * it a tile shows, and the keyframes that grow a tile into the preview. Pure, so the motion can
 * be reasoned about without a browser.
 */

export type Size = { readonly width: number; readonly height: number }

export type Box = Size & { readonly left: number; readonly top: number }

export type PreviewContent =
  | { readonly kind: 'image'; readonly natural: Size }
  | { readonly kind: 'pdf' }
  | { readonly kind: 'markdown'; readonly text: string }

/** Space kept clear between the preview and every window edge, in px (`--ui-space-12`). */
export const PREVIEW_MARGIN = 48

/**
 * The widest a document sheet (PDF or Markdown) grows, in px: about one letter page at reading
 * size, and a comfortable measure for 16px body text.
 */
export const PREVIEW_SHEET_WIDTH = 720

/**
 * The open preview's box in the window. Images fit inside the margin and never grow past their
 * natural size; a document sheet takes the full height and up to `PREVIEW_SHEET_WIDTH` of the width.
 */
export const fitPreview = (viewport: Size, content: PreviewContent): Box => {
  const roomWidth = Math.max(1, viewport.width - PREVIEW_MARGIN * 2)
  const roomHeight = Math.max(1, viewport.height - PREVIEW_MARGIN * 2)
  let width: number
  let height: number
  if (content.kind === 'image') {
    // An image without intrinsic dimensions (some SVGs) gets the largest square that fits.
    const natural =
      content.natural.width > 0 && content.natural.height > 0
        ? content.natural
        : { width: Math.min(roomWidth, roomHeight), height: Math.min(roomWidth, roomHeight) }
    const scale = Math.min(1, roomWidth / natural.width, roomHeight / natural.height)
    width = Math.max(1, Math.round(natural.width * scale))
    height = Math.max(1, Math.round(natural.height * scale))
  } else {
    width = Math.min(roomWidth, PREVIEW_SHEET_WIDTH)
    height = roomHeight
  }
  return {
    left: Math.round((viewport.width - width) / 2),
    top: Math.round((viewport.height - height) / 2),
    width,
    height,
  }
}

/**
 * The part of the open preview that a square tile shows, in preview-local px: the centred square
 * of a photo (`object-position: center`) or the top of page one (`object-position: top`).
 */
export const tileCrop = (kind: PreviewContent['kind'], preview: Size): Box => {
  const side = Math.min(preview.width, preview.height)
  return kind === 'image'
    ? {
        left: (preview.width - side) / 2,
        top: (preview.height - side) / 2,
        width: side,
        height: side,
      }
    : { left: 0, top: 0, width: side, height: side }
}

export type MorphKeyframes = {
  /** The rounded window onto the file: its size, place, scale and corner radius. */
  readonly frame: readonly [Keyframe, Keyframe]
  /** The file inside the window: its offset, and for wide tiles its fade. */
  readonly content: readonly [Keyframe, Keyframe]
}

/**
 * Keyframes from the tile (`from`, on screen) to the open preview (`to`, on screen). The frame is
 * positioned at `to` with `transform-origin: 0 0`, so its start is a translate back to the tile.
 *
 * A square tile shows a crop of the file, so the frame starts as that crop scaled down to the
 * tile, with the file offset so the crop sits in it; the scale is uniform, so nothing stretches.
 * A wide tile shows a name rather than the file, so the frame starts as the tile's own box and the
 * file fades in as it grows. Corner radii are divided by the scale so they look constant.
 */
export const morphKeyframes = (
  from: Box,
  to: Box,
  crop: Box | null,
  radius: { readonly tile: number; readonly preview: number }
): MorphKeyframes => {
  const end = {
    frame: {
      width: `${to.width}px`,
      height: `${to.height}px`,
      transform: 'translate(0px, 0px) scale(1)',
      borderRadius: `${radius.preview}px`,
    },
    content: { transform: 'translate(0px, 0px)', opacity: 1 },
  }
  const dx = from.left - to.left
  const dy = from.top - to.top
  if (crop) {
    const scale = from.width / crop.width
    return {
      frame: [
        {
          width: `${crop.width}px`,
          height: `${crop.height}px`,
          transform: `translate(${dx}px, ${dy}px) scale(${scale})`,
          borderRadius: `${radius.tile / scale}px`,
        },
        end.frame,
      ],
      content: [
        { transform: `translate(${-crop.left}px, ${-crop.top}px)`, opacity: 1 },
        end.content,
      ],
    }
  }
  return {
    frame: [
      {
        width: `${from.width}px`,
        height: `${from.height}px`,
        transform: `translate(${dx}px, ${dy}px) scale(1)`,
        borderRadius: `${radius.tile}px`,
      },
      end.frame,
    ],
    content: [{ transform: 'translate(0px, 0px)', opacity: 0 }, end.content],
  }
}

/** True when `tile` is wholly inside `tray`, the scrolling row that clips it. */
export const isTileVisible = (tile: Box, tray: Box): boolean =>
  tile.left >= tray.left - 1 && tile.left + tile.width <= tray.left + tray.width + 1
