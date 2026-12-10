// Pointer handling for the Windows panel drag handle. Kept free of React and
// Tauri imports so the tricky ordering (quick taps, double-click reset, DPI
// changes between monitors) can be exercised in unit tests.

/** Pointer travel, in CSS pixels, before a press counts as a drag. */
export const PANEL_DRAG_THRESHOLD_PX = 4

export type PanelDragStart = {
  button: number
  detail: number
  screenX: number
  screenY: number
}

export type PanelDragPointer = {
  screenX: number
  screenY: number
}

export type PanelDragWindow<Position> = {
  outerPosition: () => Promise<{ x: number; y: number }>
  setPosition: (position: Position) => Promise<unknown>
}

export type PanelDragDeps<Position> = {
  appWindow: PanelDragWindow<Position>
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>
  createPosition: (x: number, y: number) => Position
  devicePixelRatio: () => number
  addWindowListener: (
    type: "mousemove" | "mouseup",
    handler: (event: PanelDragPointer) => void
  ) => void
  removeWindowListener: (
    type: "mousemove" | "mouseup",
    handler: (event: PanelDragPointer) => void
  ) => void
  requestFrame: (callback: () => void) => number
  cancelFrame: (handle: number) => void
}

export type PanelDragSession = {
  /** Wait for any pending drag save, then snap back to the tray. */
  reset: () => Promise<void>
  /** Stop the session without saving (panel unmounted). */
  cancel: () => void
}

/** A press only starts a drag: left button, Windows, and not the second half
 * of a double-click (that press is a reset, not a move). */
export function isPanelDragStart(event: PanelDragStart, isWindows: boolean): boolean {
  return isWindows && event.button === 0 && event.detail <= 1
}

export function beginPanelDrag<Position>(
  start: PanelDragStart,
  deps: PanelDragDeps<Position>
): PanelDragSession {
  const startCx = start.screenX
  const startCy = start.screenY
  let lastCx = startCx
  let lastCy = startCy
  let appliedCx = startCx
  let appliedCy = startCy
  // Physical window origin, accumulated from pointer deltas. Working in
  // physical pixels with the current devicePixelRatio keeps the window under
  // the pointer when it crosses monitors with different scale factors.
  let physX = 0
  let physY = 0
  let moved = false
  let ready = false
  let released = false
  let finished = false
  let rafId: number | null = null
  let pending: Promise<void> = Promise.resolve()

  const applyMove = () => {
    rafId = null
    const dpr = deps.devicePixelRatio() || 1
    physX += (lastCx - appliedCx) * dpr
    physY += (lastCy - appliedCy) * dpr
    appliedCx = lastCx
    appliedCy = lastCy
    return deps.appWindow.setPosition(deps.createPosition(physX, physY)).catch(() => {})
  }

  const removeListeners = () => {
    deps.removeWindowListener("mousemove", onMove)
    deps.removeWindowListener("mouseup", onMouseUp)
  }

  const finish = () => {
    if (finished) return
    finished = true
    removeListeners()
    if (!ready) return

    // Flush the final pointer position before the backend clamps and saves it.
    let finalMove: Promise<unknown> = Promise.resolve()
    if (moved) {
      if (rafId != null) {
        deps.cancelFrame(rafId)
        rafId = null
        finalMove = applyMove()
      }
      pending = finalMove
        .then(() => deps.invoke("set_panel_dragging", { dragging: false, save: true }))
        .then(
          () => {},
          () => {}
        )
    } else {
      // A plain click (no real movement) must not pin the panel to a saved spot.
      pending = deps.invoke("set_panel_dragging", { dragging: false, save: false }).then(
        () => {},
        () => {}
      )
    }
  }

  const onMove = (event: PanelDragPointer) => {
    lastCx = event.screenX
    lastCy = event.screenY
    if (
      !moved &&
      Math.hypot(lastCx - startCx, lastCy - startCy) >= PANEL_DRAG_THRESHOLD_PX
    ) {
      moved = true
    }
    if (ready && moved && rafId == null) rafId = deps.requestFrame(applyMove)
  }

  const onMouseUp = () => {
    released = true
    finish()
  }

  // Listen immediately, before the async origin lookup: a very fast tap can
  // release before outerPosition resolves, and must not leave the panel stuck
  // to the pointer (or save the spot on the next click).
  deps.addWindowListener("mousemove", onMove)
  deps.addWindowListener("mouseup", onMouseUp)

  void (async () => {
    let origin: { x: number; y: number }
    try {
      origin = await deps.appWindow.outerPosition()
    } catch {
      removeListeners()
      finished = true
      return
    }
    if (finished || released) {
      finished = true
      removeListeners()
      return
    }
    physX = origin.x
    physY = origin.y
    ready = true
    void Promise.resolve(deps.invoke("set_panel_dragging", { dragging: true })).catch(() => {})
    // The pointer may already have moved while the origin was being read.
    if (moved && rafId == null) rafId = deps.requestFrame(applyMove)
  })()

  return {
    reset: async () => {
      await pending
      await deps.invoke("reset_panel_position")
    },
    cancel: () => {
      if (finished) return
      finished = true
      removeListeners()
      if (rafId != null) {
        deps.cancelFrame(rafId)
        rafId = null
      }
      if (ready) {
        void Promise.resolve(deps.invoke("set_panel_dragging", { dragging: false })).catch(
          () => {}
        )
      }
    },
  }
}
