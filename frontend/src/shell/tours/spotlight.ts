// Keep the real target interactive. The ring paints only outside its bounds.
// A manual popover also works above native modal dialogs and PDF layers.
export function spotlight(card: HTMLElement) {
  const layer = document.createElement('div')
  const ring = document.createElement('div')
  const arrow = document.createElement('div')
  layer.className = 'yy-tour-layer'
  layer.dataset.tourRunning = ''
  ring.className = 'yy-tour-ring'
  arrow.className = 'yy-tour-arrow'
  layer.append(ring, arrow, card)
  let target: HTMLElement | null = null
  let frame = 0
  const controller = new AbortController()
  const signal = controller.signal
  let manual: {x:number; y:number} | undefined
  let drag: {pointer:number; dx:number; dy:number} | undefined
  const handle = card.querySelector<HTMLElement>('.yt-top')!
  handle.addEventListener('pointerdown', event=>{
    if (drag || !event.isPrimary || event.button !== 0 || (event.target as Element).closest('button')) return
    event.preventDefault()
    const rect = card.getBoundingClientRect()
    drag = {pointer:event.pointerId, dx:event.clientX-rect.left, dy:event.clientY-rect.top}
    handle.setPointerCapture(event.pointerId)
  },{signal})
  handle.addEventListener('pointermove', event=>{
    if (drag?.pointer !== event.pointerId) return
    manual = {x:event.clientX-drag.dx, y:event.clientY-drag.dy}
    position()
  },{signal})
  handle.addEventListener('lostpointercapture', event=>{
    if (drag?.pointer === event.pointerId) drag = undefined
  },{signal})
  const resize = new ResizeObserver(position)
  resize.observe(card)
  window.addEventListener('resize', position, {signal})
  document.addEventListener('scroll', position, {capture:true,signal})
  window.visualViewport?.addEventListener('resize',position,{signal})
  window.visualViewport?.addEventListener('scroll',position,{signal})

  function position() {
    if (!frame) frame = requestAnimationFrame(layout)
  }

  function layout() {
    frame = 0
    if (signal.aborted) return
    const viewport = visualViewport
    const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0
    const width = viewport?.width ?? innerWidth, height = viewport?.height ?? innerHeight
    const right = left + width, bottom = top + height
    const clamp = (n:number, min:number, max:number) => Math.max(min, Math.min(max,n))
    const gap = 20, margin = Math.min(12, Math.floor(Math.min(width,height)/8))
    card.style.width = Math.min(card.classList.contains('yt-large') ? 570 : 406, width - 2*margin) + 'px'
    // Never crop the controls to fit a narrow gap around a large target.
    // Only the instruction body scrolls when the viewport itself is short.
    card.style.maxHeight = height - 2*margin + 'px'
    const rect = target?.getBoundingClientRect()
    const x1 = Math.max(left, (rect?.left ?? 0) - 5)
    const y1 = Math.max(top, (rect?.top ?? 0) - 5)
    const x2 = Math.min(right, (rect?.right ?? 0) + 5)
    const y2 = Math.min(bottom, (rect?.bottom ?? 0) + 5)
    const cx = (x1+x2)/2, cy = (y1+y2)/2
    const w = card.offsetWidth, h = card.offsetHeight
    const px = (n:number) => Math.round(n) + 'px'
    const place = (el:HTMLElement,x:number,y:number) => { el.style.left = px(x); el.style.top = px(y) }
    const setCard = (x:number,y:number) => place(card,clamp(x,left+margin,right-w-margin),clamp(y,top+margin,bottom-card.offsetHeight-margin))
    ring.hidden = !rect || x2 <= x1 || y2 <= y1
    arrow.hidden = ring.hidden || !!manual
    layer.classList.toggle('yy-tour-center',ring.hidden)
    if (!ring.hidden) {
      place(ring, x1,y1)
      ring.style.width = px(x2-x1)
      ring.style.height = px(y2-y1)
    }
    if (manual) return setCard(manual.x,manual.y)
    if (ring.hidden) return setCard(left+(width-w)/2, top+(height-h)/2)
    const space = {right:right-x2, left:x1-left, top:y1-top, bottom:bottom-y2}
    const horizontal = Math.max(space.right,space.left) >= w+gap+margin
    const vertical = Math.max(space.top,space.bottom) >= h+gap+margin
    if (horizontal && (!vertical || x1-left < 75 || y2-y1 > 80)) {
      const after = space.right >= space.left
      setCard(after ? x2+gap : x1-w-gap,cy-h/2)
      place(arrow,card.offsetLeft+(after ? 0 : w),clamp(cy,card.offsetTop+21,card.offsetTop+card.offsetHeight-21))
      arrow.dataset.side = after ? 'left' : 'right'
    } else {
      const below = space.bottom >= space.top
      if (!vertical) {
        // A page, editor or file list can cover the entire viewport. Keep
        // the card intact at the nearest edge, with no misleading arrow.
        arrow.hidden = true
        return setCard(cx-w/2, below ? bottom-h-margin : top+margin)
      }
      setCard(cx-Math.min(92,w/2),below ? y2+gap : y1-gap-card.offsetHeight)
      place(arrow,clamp(cx,card.offsetLeft+22,card.offsetLeft+w-22),card.offsetTop+(below ? 0 : card.offsetHeight))
      arrow.dataset.side = below ? 'top' : 'bottom'
    }
  }
  return {
    target: () => target,
    show(next: HTMLElement | null, parent: HTMLElement) {
      if (layer.parentElement !== parent) {
        if (typeof layer.showPopover === 'function') layer.popover = 'manual'
        parent.append(layer)
        if (layer.popover) {
          try { layer.showPopover() } catch { layer.removeAttribute('popover') }
        }
      }
      if (next !== target) {
        if (target) resize.unobserve(target)
        target = next
        if (target) {
          resize.observe(target)
          target.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'})
        }
      }
      if (frame) cancelAnimationFrame(frame)
      layout()
    },
    dispose() {
      controller.abort()
      resize.disconnect()
      cancelAnimationFrame(frame)
      layer.remove()
    },
  }
}
