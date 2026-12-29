(() => {
  let preference
  try { preference = localStorage.getItem('folio.theme') } catch { /* Storage may be disabled. */ }
  const backgrounds = { native: '#FFFFFF', paper: '#FCFBF8', pro: '#FFFFFF', graphite: '#1D1F22' }
  const theme = Object.hasOwn(backgrounds, preference) ? preference :
    (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'graphite' : 'native')
  document.documentElement.dataset.theme = theme
  document.documentElement.style.backgroundColor = `var(--bg-app, ${backgrounds[theme]})`
})()
