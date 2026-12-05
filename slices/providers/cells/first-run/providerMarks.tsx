import { PROVIDER_MARKS, type ProviderMarkId } from '../../kernel/index.js'

export type { ProviderMarkId }

/** One provider mark at the size of its box. */
export const ProviderMark = ({ id }: { readonly id: ProviderMarkId }) => {
  const mark = PROVIDER_MARKS[id]
  return (
    <svg viewBox={mark.viewBox} fill="none" aria-hidden="true" focusable="false">
      {mark.paths.map((path, index) => (
        <path
          key={index}
          d={path.d}
          fill="currentColor"
          opacity={path.opacity}
          transform={path.transform}
        />
      ))}
    </svg>
  )
}
