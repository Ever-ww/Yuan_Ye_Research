// Feature tests exercise a returning workspace. The tour suites cover fresh profiles.
export async function returningUser(page) {
  await page.addInitScript(() => {
    if (window === top && location.protocol.startsWith('http') && !localStorage.getItem('yy.tours.v1')) {
      localStorage.setItem('yy.tours.v1', JSON.stringify({ '@auto': { state: 'skipped' } }))
    }
  })
}
