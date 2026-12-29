import { useEffect, useMemo, useRef, useState } from 'react'
import { Dialog } from '../../components/Dialog'
import { useWorkbench } from '../../store/workbenchStore'
import { useDark } from '../../utils/useDark'
import { getMermaidSvg, mermaidInstance, renderMermaidSvg } from './mermaid'

export function MermaidBlock({ code }: { code: string }) {
  const dark = useDark()
  const theme = useWorkbench(state => state.prefs.theme)
  const appearance = useMemo(() => ({ dark, theme }), [dark, theme])
  const diagram = useMemo(() => ({ code, appearance, cached: getMermaidSvg(code, appearance) }), [code, appearance])
  const revision = useRef(0)
  const [expanded, setExpanded] = useState(false)
  const [result, setResult] = useState<{ diagram: typeof diagram; svg?: string; failed?: boolean }>()
  useEffect(() => {
    const version = ++revision.current
    if (diagram.cached) return
    void renderMermaidSvg(diagram.code, diagram.appearance).then(
      svg => { if (revision.current === version) setResult({ diagram, svg }) },
      () => { if (revision.current === version) setResult({ diagram, failed: true }) },
    )
    return () => { revision.current++ }
  }, [diagram])
  const current = result?.diagram === diagram ? result : undefined
  const svg = diagram.cached ?? current?.svg
  const markup = useMemo(() => svg && mermaidInstance(svg), [svg])
  const original = useMemo(() => {
    if (!expanded || !svg) return
    const width = Number(svg.match(/\bviewBox="\S+\s+\S+\s+([\d.]+)/)?.[1])
    return { width: width > 0 ? width : undefined, html: mermaidInstance(svg) }
  }, [expanded, svg])
  if (current?.failed) return <><small>图表无法渲染，请检查 Mermaid 语法</small><code>{code}</code></>
  if (!markup) return <code>{code}</code>
  return <>
    <div className="diagram-scroll" dangerouslySetInnerHTML={{ __html: markup }} />
    <button type="button" className="text-button diagram-zoom" aria-haspopup="dialog"
      onClick={event => {
        event.currentTarget.focus()
        setExpanded(true)
      }}>原尺寸查看</button>
    {original && <Dialog title="Mermaid 图表 · 原尺寸" close={() => setExpanded(false)} wide>
      <div className="diagram-scroll diagram-preview" role="region" aria-label="图表，可横向和纵向滚动"
        tabIndex={0} data-initial-focus>
        <div className="diagram-original" style={{ width: original.width }} dangerouslySetInnerHTML={{ __html: original.html }} />
      </div>
    </Dialog>}
  </>
}
