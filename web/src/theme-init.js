(() => {
  let preference
  try { preference = localStorage.getItem('folio.theme') } catch { /* Storage may be disabled. */ }
  const backgrounds = { native: '#FFFFFF', paper: '#FAF7F0', pro: '#FCFCFD', graphite: '#20252E' }
  const systemTheme = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'graphite' : 'native'
  const theme = preference === 'dark' ? 'graphite' :
    preference == null || preference === 'auto' ? systemTheme :
    Object.hasOwn(backgrounds, preference) ? preference : 'native'
  document.documentElement.dataset.theme = theme
  document.documentElement.style.backgroundColor = `var(--bg-app, ${backgrounds[theme]})`
})()
