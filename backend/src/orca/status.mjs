// Only the public web entry is needed. A process listening on 6768 may be another app.
export async function probeOrca() {
  try {
    const page = await fetch('http://127.0.0.1:6768/web-index.html', {
      redirect: 'error',
      signal: AbortSignal.timeout(2500),
    })
    if (!page.ok || !page.headers.get('content-type')?.includes('text/html')) {
      await page.body?.cancel()
      return false
    }
    const html = await page.text()
    return /<title>Orca(?: Web)?<\/title>/i.test(html) && html.includes('id="root"')
  } catch {
    return false
  }
}
