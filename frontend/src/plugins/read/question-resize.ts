import './question-resize.css'

// Each PDF tab owns a single question bubble. Keep the requested dimensions
// on that element, independent of the space available at any one selection.
export function enableQuestionResize(
  box: HTMLElement, scroller: HTMLElement, schedule: () => void, signal: AbortSignal,
) {
  let alignment = .5
  let drag: {
    grip: HTMLElement; id: number; x: number; y: number; width: number; height: number; pointer: number
  } | undefined

  function cancel() {
    if (!drag) return
    if (drag.grip.hasPointerCapture(drag.id)) drag.grip.releasePointerCapture(drag.id)
    drag = undefined
    delete box.dataset.resizing
  }
  window.addEventListener('blur', cancel, { signal })
  signal.addEventListener('abort', cancel, { once: true })

  for (const edge of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
    const grip = document.createElement('span')
    grip.dataset.resize = edge
    grip.title = '拖动调整大小，双击恢复默认大小'
    grip.style.cursor = edge + '-resize'
    grip.setAttribute('aria-hidden', 'true')
    box.append(grip)
    const dx = edge.includes('e') ? 1 : edge.includes('w') ? -1 : 0
    const dy = edge.includes('s') ? 1 : edge.includes('n') ? -1 : 0
    grip.onpointerdown = e => {
      if (drag || e.button !== 0 || !e.isPrimary) return
      e.preventDefault()
      grip.setPointerCapture(e.pointerId)
      drag = {
        grip, id: e.pointerId, x: e.clientX, y: e.clientY, width: box.offsetWidth, height: box.offsetHeight,
        pointer: parseFloat(box.style.getPropertyValue('--pointer')),
      }
      box.dataset.resizing = edge
    }
    grip.onpointermove = e => {
      if (!drag || drag.id !== e.pointerId || grip !== drag.grip) return
      if (dx) {
        const width = Math.max(1, Math.min(scroller.clientWidth - 16, Math.max(320, drag.width + dx * (e.clientX - drag.x))))
        // Fix the opposite side until an edge reaches the selected text or
        // the viewport. Keep the arrow over the selection after reflow.
        const pointer = drag.pointer + (dx < 0 ? width - drag.width : 0)
        alignment = Math.min(1, Math.max(0, pointer / width))
        box.style.width = width + 'px'
      }
      if (dy) {
        const height = drag.height + dy * (e.clientY - drag.y)
        const min = Math.min(228, drag.height)
        box.style.height = Math.min(parseFloat(box.style.maxHeight), Math.max(min, height)) + 'px'
        box.dataset.sized = ''
      }
      schedule()
    }
    grip.onlostpointercapture = e => { if (e.pointerId === drag?.id) cancel() }
    grip.ondblclick = () => {
      alignment = .5
      box.style.width = box.style.height = ''
      delete box.dataset.sized
      schedule()
    }
  }
  return {
    cancel,
    height: () => parseFloat(box.style.height) || 0,
    offset: (width: number) => alignment * width,
  }
}
