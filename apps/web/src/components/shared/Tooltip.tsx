import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { localRect, viewportWidth, viewportHeight } from '@/utils/zoom'

// Visual styling shared by the dashboard's tooltips. Matches the
// MetricChart Recharts tooltip, the cluster-map traffic tooltip, and
// the resource-usage cell tooltip — three places that previously each
// inlined their own copy of the same JSX. New surfaces should compose
// these so the whole app reads as one design.
//
// Usage:
//   <HoverTooltip
//     body={
//       <>
//         <TooltipHeader>{title}</TooltipHeader>
//         <TooltipRow color="#22d68a" label="Used" value="42m" />
//       </>
//     }
//   >
//     <span>hover me</span>
//   </HoverTooltip>
//
// Or, when the caller already manages mouse state, render
// <TooltipPanel> + rows directly inside their own portal.

// The surface every floating tooltip shares (this panel, the charts', the
// cluster map's): frosted glass on the card colour — white in light, the card
// charcoal in dark — at 65 % over an 8 px blur, so it reads clearly over a
// chart and still keeps the shape of what lies under it. Opacity modifiers
// follow Tailwind's 5-step scale (/60, /65, /70…); a value off it compiles to
// nothing unless bracketed (/[0.63]). (It used to be the elevated grey at
// 95 %, a utility that compiled to nothing until 2026-10: in practice the
// panel had no background at all.)
export const TOOLTIP_SURFACE = 'bg-kb-card/65 backdrop-blur backdrop-saturate-150 border border-kb-border shadow-xl'

// Solid mode drops the translucency + backdrop-blur for surfaces that
// hover over plain toolbar chrome (no data visible underneath worth
// seeing through). Default is the translucent variant used over charts
// and the cluster map, where the blur preserves spatial context.
export function TooltipPanel({ children, className = '', solid = false }: { children: ReactNode; className?: string; solid?: boolean }) {
  const surface = solid ? 'bg-kb-elevated border border-kb-border-active shadow-2xl' : TOOLTIP_SURFACE
  return (
    <div
      className={`${surface} rounded-md px-3 py-2 text-[11px] ${className}`}
    >
      {children}
    </div>
  )
}

export function TooltipHeader({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="text-kb-text-primary font-mono font-semibold text-[12px] tabular-nums mb-2 pb-1.5 border-b border-kb-border flex items-baseline justify-between gap-3">
      <span className="truncate">{children}</span>
      {right && <span className="text-[10px] font-normal uppercase tracking-wider text-kb-text-tertiary shrink-0">{right}</span>}
    </div>
  )
}

interface TooltipRowProps {
  // Hex / CSS color string for the leading dot. Pass `null` to omit
  // the dot (e.g. for plain footer notes).
  color?: string | null
  label: string
  value?: ReactNode
}

export function TooltipRow({ color, label, value }: TooltipRowProps) {
  return (
    <div className="flex items-center gap-2">
      {color != null && (
        <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: color }} />
      )}
      <span className="text-kb-text-secondary truncate">{label}</span>
      {value !== undefined && (
        <span className="ml-auto tabular-nums font-mono text-kb-text-primary">{value}</span>
      )}
    </div>
  )
}

export function TooltipNote({ children }: { children: ReactNode }) {
  return <div className="text-[11px] text-kb-text-secondary leading-relaxed">{children}</div>
}

// HoverTooltip wraps a trigger element and renders the body in a
// portal positioned just below the trigger when the mouse enters.
// Pointer-events on the tooltip are off by default — anything that
// needs interaction inside (e.g. an Ask Kobi button) should pass
// `interactive` so the tooltip stays open while the cursor is over
// it. The default suits the static-info case where any mouseleave
// dismisses cleanly.
interface HoverTooltipProps {
  body: ReactNode
  children: ReactNode
  interactive?: boolean
  // Pixel offset below the trigger's bottom edge. 6px reads as
  // "anchored but not crowding" in our type sizes.
  offset?: number
  // Override min-width on the panel — default 200px. Useful when
  // the tooltip is intentionally narrow (single-line).
  minWidth?: number
  // Cap on tooltip width. Without this, a long-form note line
  // (e.g. an explanatory sentence inside TooltipNote) would stretch
  // the panel across half the viewport. The default is wide enough
  // for typical 2-line wraps and tight enough to read like a chip
  // rather than a sub-window. Override per-call when a panel
  // legitimately needs more breathing room.
  maxWidth?: number
  // Drop translucency + backdrop blur. Use over plain toolbar chrome
  // where the blurred backdrop adds noise instead of context.
  solid?: boolean
}

// Position threshold for the auto-flip below → above. The tooltip's
// content height varies, but ~240px covers our typical body (header
// + 3-6 rows + ~8px slack from viewport edge). Triggers near the
// bottom of the viewport flip to an above-anchored tooltip so they
// don't render off-screen — observed on the last row of the
// namespace tiles section, which sits at the bottom of the page.
const FLIP_THRESHOLD_PX = 240

// alignRight: triggers near the RIGHT viewport edge anchor the tooltip's
// right edge to the trigger's right edge (via CSS `right`) instead of
// left-to-left — otherwise the panel overflows and clips (first observed
// on the sign-off shield in the incidents table's last column).
type AnchoredPos = { alignRight: boolean; x: number; rightX: number } & (
  | { kind: 'below'; top: number }
  | { kind: 'above'; bottom: string }
)

export function HoverTooltip({
  body,
  children,
  interactive = false,
  offset = 6,
  minWidth = 200,
  maxWidth = 320,
  solid = false,
}: HoverTooltipProps) {
  const triggerRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<AnchoredPos | null>(null)

  function handleEnter() {
    const node = triggerRef.current
    if (!node) return
    const rect = localRect(node)
    const spaceBelow = viewportHeight() - rect.bottom
    const anchor = {
      // Horizontal: left-to-left normally; right-to-right when the panel
      // could overflow the viewport's right edge.
      alignRight: rect.left + maxWidth + 8 > viewportWidth(),
      x: rect.left,
      rightX: Math.max(8, viewportWidth() - rect.right),
    }
    if (spaceBelow < FLIP_THRESHOLD_PX) {
      // Anchor the tooltip's BOTTOM edge `offset` px above the
      // trigger's top edge. CSS `bottom` measures from the viewport
      // bottom, so the window's height - rect.top + offset puts the
      // tooltip's bottom edge `offset` px above rect.top.
      setPos({
        ...anchor,
        kind: 'above',
        // In local pixels, not 100vh: under the density zoom, Chromium scales
        // viewport units too (utils/zoom.ts).
        bottom: `${viewportHeight() - rect.top + offset}px`,
      })
    } else {
      setPos({
        ...anchor,
        kind: 'below',
        top: rect.bottom + offset,
      })
    }
  }

  function handleLeave() {
    setPos(null)
  }

  return (
    <>
      {/* Wrapper is a real layout box (NOT display:contents) so that
          getBoundingClientRect returns the trigger's actual coords.
          A contents wrapper would collapse to 0×0 and the portal'd
          tooltip would anchor at viewport (0,0). The wrapper takes
          the natural display of its parent context — block in a
          grid cell, inline-block in a flex row — by leaving display
          unset and letting the children dictate sizing. */}
      {/* Focus opens it too, so a trigger that is a button reads from
          the keyboard the same as from the mouse. */}
      <div
        ref={triggerRef}
        onMouseEnter={handleEnter}
        onMouseLeave={handleLeave}
        onFocus={handleEnter}
        onBlur={handleLeave}
      >
        {children}
      </div>
      {pos &&
        createPortal(
          <div
            className={`fixed z-[9999] ${interactive ? 'pointer-events-auto' : 'pointer-events-none'}`}
            style={{
              left: pos.alignRight ? undefined : pos.x,
              right: pos.alignRight ? pos.rightX : undefined,
              top: pos.kind === 'below' ? pos.top : undefined,
              bottom: pos.kind === 'above' ? pos.bottom : undefined,
              minWidth,
              maxWidth,
            }}
            onMouseEnter={interactive ? handleEnter : undefined}
            onMouseLeave={interactive ? handleLeave : undefined}
          >
            <TooltipPanel solid={solid}>{body}</TooltipPanel>
          </div>,
          document.body,
        )}
    </>
  )
}
