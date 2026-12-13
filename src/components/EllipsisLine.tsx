import { useLayoutEffect, useRef, type ReactNode } from 'react'

interface EllipsisLineProps {
  className: string
  children: ReactNode
}

/**
 * A one-line text block that ends in an ellipsis when it does not fit.
 * Hovering a truncated line reveals the full text through the native tooltip;
 * a line that fits carries no title, so the tooltip never repeats what is
 * already visible.
 */
export function EllipsisLine({ className, children }: EllipsisLineProps) {
  const ref = useRef<HTMLDivElement>(null)
  // No dependency array on purpose: the text changes on every progress tick.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (el.scrollWidth > el.clientWidth + 1) el.title = (el.textContent ?? '').trim()
    else el.removeAttribute('title')
  })
  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  )
}
