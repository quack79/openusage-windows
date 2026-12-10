import { describe, expect, it, vi, type Mock } from "vitest"
import {
  PANEL_DRAG_THRESHOLD_PX,
  beginPanelDrag,
  isPanelDragStart,
  type PanelDragDeps,
  type PanelDragPointer,
} from "./panel-drag"

type TestPosition = { x: number; y: number }

type Harness = {
  deps: PanelDragDeps<TestPosition>
  calls: string[]
  setPosition: Mock
  invoke: Mock
  listeners: Map<string, Set<(event: PanelDragPointer) => void>>
  state: { dpr: number }
  emit: (type: "mousemove" | "mouseup", event?: PanelDragPointer) => void
  flushFrames: () => void
  settle: () => Promise<void>
}

function harness(): Harness {
  const listeners = new Map<string, Set<(event: PanelDragPointer) => void>>()
  const frames = new Map<number, () => void>()
  const state = { dpr: 1 }
  let nextFrame = 0
  const calls: string[] = []
  const setPosition = vi.fn((position: unknown) => {
    calls.push("setPosition:" + JSON.stringify(position))
    return Promise.resolve()
  })
  const invoke = vi.fn((command: string, args?: Record<string, unknown>) => {
    calls.push(command + ":" + JSON.stringify(args ?? {}))
    return Promise.resolve()
  })
  const deps: PanelDragDeps<TestPosition> = {
    appWindow: {
      outerPosition: async () => ({ x: 100, y: 200 }),
      setPosition,
    },
    invoke,
    createPosition: (x, y) => ({ x, y }),
    devicePixelRatio: () => state.dpr,
    addWindowListener: (type, handler) => {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(handler)
    },
    removeWindowListener: (type, handler) => {
      listeners.get(type)?.delete(handler)
    },
    requestFrame: (callback) => {
      nextFrame += 1
      frames.set(nextFrame, callback)
      return nextFrame
    },
    cancelFrame: (handle) => {
      frames.delete(handle)
    },
  }

  const emit = (type: "mousemove" | "mouseup", event: PanelDragPointer = { screenX: 0, screenY: 0 }) => {
    for (const handler of [...(listeners.get(type) ?? [])]) handler(event)
  }
  const flushFrames = () => {
    for (const [handle, callback] of [...frames]) {
      frames.delete(handle)
      callback()
    }
  }
  // Let the controller's async origin lookup and promise chains run; no clock.
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
  }

  return { deps, calls, setPosition, invoke, listeners, state, emit, flushFrames, settle }
}

async function startDrag(h: Harness, start = { screenX: 100, screenY: 200 }) {
  const session = beginPanelDrag(
    { button: 0, detail: 1, screenX: start.screenX, screenY: start.screenY },
    h.deps
  )
  await h.settle()
  return session
}

describe("isPanelDragStart", () => {
  const base = { button: 0, detail: 1, screenX: 0, screenY: 0 }

  it("accepts the first left-button press on Windows", () => {
    expect(isPanelDragStart(base, true)).toBe(true)
  })

  it("rejects the second press of a double-click so it cannot drag or save", () => {
    expect(isPanelDragStart({ ...base, detail: 2 }, true)).toBe(false)
  })

  it("rejects non-left buttons and non-Windows platforms", () => {
    expect(isPanelDragStart({ ...base, button: 1 }, true)).toBe(false)
    expect(isPanelDragStart(base, false)).toBe(false)
  })
})

describe("beginPanelDrag", () => {
  it("ignores a tap that is released before the window origin arrives", async () => {
    const h = harness()
    const origin = Promise.withResolvers<{ x: number; y: number }>()
    h.deps.appWindow.outerPosition = () => origin.promise

    const session = beginPanelDrag(
      { button: 0, detail: 1, screenX: 100, screenY: 200 },
      h.deps
    )
    h.emit("mouseup", { screenX: 100, screenY: 200 })
    origin.resolve({ x: 100, y: 200 })
    await h.settle()

    expect(h.invoke).not.toHaveBeenCalled()
    expect(h.setPosition).not.toHaveBeenCalled()
    expect(h.listeners.get("mousemove")?.size ?? 0).toBe(0)
    expect(h.listeners.get("mouseup")?.size ?? 0).toBe(0)

    await session.reset()
    expect(h.calls).toEqual(["reset_panel_position:{}"])
  })

  it("does not move or save for a shaky click under the threshold", async () => {
    const h = harness()
    await startDrag(h)

    h.emit("mousemove", {
      screenX: 100 + PANEL_DRAG_THRESHOLD_PX - 1,
      screenY: 200,
    })
    h.emit("mouseup", { screenX: 100 + PANEL_DRAG_THRESHOLD_PX - 1, screenY: 200 })
    h.flushFrames()
    await h.settle()

    expect(h.setPosition).not.toHaveBeenCalled()
    expect(h.invoke).toHaveBeenLastCalledWith("set_panel_dragging", {
      dragging: false,
      save: false,
    })
  })

  it("moves in physical pixels using the current devicePixelRatio", async () => {
    const h = harness()
    await startDrag(h)

    h.emit("mousemove", { screenX: 110, screenY: 205 })
    h.flushFrames()
    await h.settle()

    h.state.dpr = 2
    h.emit("mousemove", { screenX: 120, screenY: 205 })
    h.flushFrames()
    await h.settle()

    expect(h.setPosition.mock.calls.map(([position]) => position)).toEqual([
      { x: 110, y: 205 },
      { x: 130, y: 205 },
    ])
  })

  it("waits for the pending drag save before resetting, so reset wins", async () => {
    const h = harness()
    const move = Promise.withResolvers<void>()
    h.deps.appWindow.setPosition = vi.fn(() => move.promise)
    const session = await startDrag(h)

    h.emit("mousemove", { screenX: 140, screenY: 240 })
    // Release while the frame is still queued: the final move is flushed and
    // the save waits on it.
    h.emit("mouseup", { screenX: 140, screenY: 240 })

    const reset = session.reset()
    await h.settle()
    expect(h.invoke).not.toHaveBeenCalledWith("reset_panel_position")

    move.resolve()
    await reset

    const commands = h.invoke.mock.calls.map(([command, args]) => [
      command,
      (args as Record<string, unknown> | undefined)?.save,
    ])
    expect(commands).toEqual([
      ["set_panel_dragging", undefined],
      ["set_panel_dragging", true],
      ["reset_panel_position", undefined],
    ])
  })

  it("stops cleanly when the panel unmounts mid-drag", async () => {
    const h = harness()
    const session = await startDrag(h)

    h.emit("mousemove", { screenX: 130, screenY: 230 })
    session.cancel()
    h.flushFrames()
    await h.settle()

    expect(h.listeners.get("mousemove")?.size ?? 0).toBe(0)
    expect(h.listeners.get("mouseup")?.size ?? 0).toBe(0)
    expect(h.setPosition).not.toHaveBeenCalled()
    expect(h.invoke).toHaveBeenLastCalledWith("set_panel_dragging", {
      dragging: false,
    })
  })
})
