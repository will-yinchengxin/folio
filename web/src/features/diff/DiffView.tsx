import { useState } from 'react'
import type { Diff, DiffLine } from '../../types/api'

export function paired(lines: DiffLine[]) {
  const rows: [DiffLine | undefined, DiffLine | undefined][] = []
  let old: DiffLine[] = [], next: DiffLine[] = []
  function flush() {
    for (let i = 0; i < Math.max(old.length, next.length); i++) rows.push([old[i], next[i]])
    old = []
    next = []
  }
  for (const line of lines) {
    if (line.type === 'context') { flush(); rows.push([line, line]) }
    else if (line.type === 'del') old.push(line)
    else next.push(line)
  }
  flush()
  return rows
}

function Cell({ line, side }: { line?: DiffLine; side?: 'old' | 'new' }) {
  const prefix = line?.type === 'del' ? '−' : line?.type === 'add' ? '+' : ' '
  return <span className={'diff-cell ' + (line?.type ?? '')} data-empty={!line || undefined}>
    {side !== 'new' && <i>{line?.oldLine}</i>}
    {side !== 'old' && <i>{line?.newLine}</i>}
    <b>{prefix}</b><code>{line?.text}</code>
  </span>
}

export function DiffView({ diff }: { diff: Diff }) {
  const [split, setSplit] = useState(false)
  return <div className="diff-view">
    <div className="diff-bar toolbar">
      <strong>+{diff.added}</strong><span>−{diff.removed}</span>
      <button className="text-button" aria-pressed={!split} onClick={() => setSplit(false)}>统一</button>
      <button className="text-button" aria-pressed={split} onClick={() => setSplit(true)}>双栏</button>
    </div>
    <div className="diff-lines" role="region" aria-label="内容差异" tabIndex={0}>
      {!diff.hasChanges && <p>内容一致</p>}
      {diff.hunks.map(({ header, lines }, i) => <section key={i}>
        <div className="hunk-header">{header}</div>
        {split ? paired(lines).map(([left, right], j) => <div className="diff-pair" key={j}>
          <Cell side="old" line={left} /><Cell side="new" line={right} />
        </div>) : lines.map((line, j) => <Cell line={line} key={j} />)}
      </section>)}
    </div>
  </div>
}
