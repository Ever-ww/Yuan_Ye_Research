import { Download } from 'lucide'
import { button, div, el } from './ui'

// Only the visible asset owns a URL. File tabs store paths, never image data.
export function createAssetView() {
  const pane = div('ww-asset')
  const link = el('a')
  const download = button('下载图片', Download, () => link.click(), true, 'ww-asset-download')
  pane.hidden = download.hidden = true

  function clear() {
    pane.hidden = download.hidden = true
    pane.replaceChildren()
    if (link.hasAttribute('href')) {
      URL.revokeObjectURL(link.href)
      link.removeAttribute('href')
    }
  }

  function show(path: string, file: Blob) {
    clear()
    const image = file.type.startsWith('image/') || /\.tiff?$/i.test(path)
    const label = image ? '下载图片' : '下载文件'
    link.href = URL.createObjectURL(file)
    link.download = path.split('/').at(-1)!
    download.title = label
    download.setAttribute('aria-label', label)
    download.lastChild!.textContent = label
    pane.hidden = download.hidden = false
    if (!image) {
      pane.append(el('p', 'muted', '该文件为二进制资源，可下载后查看。'))
      return
    }
    const img = el('img')
    img.alt = path
    img.onerror = () => img.replaceWith(el('p', 'muted', '无法预览这张图片，可下载原图查看。'))
    img.src = link.href
    pane.append(img)
  }

  return { pane, download, show, clear }
}
