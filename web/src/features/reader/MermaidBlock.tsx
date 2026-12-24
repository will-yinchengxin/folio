import { useEffect, useState } from 'react'
import { useWorkbench } from '../../store/workbenchStore'
import { useDark } from '../../utils/useDark'
import { renderMermaidSvg } from './mermaid'

export function MermaidBlock({ code }: { code: string }) {
  const dark = useDark()
  const theme = useWorkbench(state => state.prefs.theme)
  const [svg, setSvg] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    setSvg('')
    void renderMermaidSvg(code, { dark }, controller.signal).then(
      rendered => { if (!controller.signal.aborted) setSvg(rendered) },
      () => { if (!controller.signal.aborted) setFailed(true) },
    )
    return () => controller.abort()
  }, [code, dark, theme])
  if (failed) return <><small>图表无法渲染，请检查 Mermaid 语法</small><code>{code}</code></>
  return svg ? <span dangerouslySetInnerHTML={{ __html: svg }} /> : <code>{code}</code>
}
