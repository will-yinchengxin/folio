import DOMPurify from 'dompurify'
import { useEffect, useState } from 'react'
import { useWorkbench } from '../../store/workbenchStore'
import { useDark } from '../../utils/useDark'

let sequence = 0
let queue = Promise.resolve()

export function MermaidBlock({ code }: { code: string }) {
  const dark = useDark()
  const theme = useWorkbench(state => state.prefs.theme)
  const [svg, setSvg] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let cancelled = false
    setFailed(false)
    setSvg('')
    // Mermaid configuration is global. Serialize theme changes with rendering.
    queue = queue.then(async () => {
      if (cancelled) return
      const { default: mermaid } = await import('mermaid')
      if (cancelled) return
      const styles = getComputedStyle(document.documentElement)
      const color = (token: string, fallback: string) => styles.getPropertyValue(token).trim() || fallback
      mermaid.initialize({ securityLevel: 'strict', startOnLoad: false, suppressErrorRendering: true,
        theme: 'base', htmlLabels: false, flowchart: { htmlLabels: false },
        themeVariables: { darkMode: dark, fontFamily: 'Inter, PingFang SC, sans-serif',
          primaryColor: color('--bg-selected', dark ? '#2E323A' : '#E7EBEF'), primaryTextColor: color('--text-primary', dark ? '#E0E3E8' : '#282B31'),
          primaryBorderColor: color('--accent', '#526E9B'), lineColor: color('--text-secondary', '#5F6672'),
          secondaryColor: color('--bg-sidebar', '#F5F6F7'), tertiaryColor: color('--bg-app', '#FFFFFF') } })
      await mermaid.parse(code)
      const result = await mermaid.render('folioDiagram' + ++sequence, code)
      if (!cancelled) setSvg(DOMPurify.sanitize(result.svg, {
        USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['foreignObject', 'a', 'image'],
      }))
    }).catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [code, dark, theme])
  if (failed) return <><small>图表无法渲染，请检查 Mermaid 语法</small><code>{code}</code></>
  return svg ? <span dangerouslySetInnerHTML={{ __html: svg }} /> : <code>{code}</code>
}
