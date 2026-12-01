// A ```mermaid block drawn by Pele (docs/specs/assistant-ui.md, "Diagrams"), in place of the registry's mermaid-diagram,
// which draws with mermaid.js. Both Markdown renderers use it: `MarkdownText` for the agents' messages, `Markdown` for
// the rest. Its colours are the theme's, as CSS variables (`[data-diagram]` in index.css): a theme switch recolours it
// without drawing it again.
import type { SyntaxHighlighterProps } from '@assistant-ui/react-markdown'
import { mount, registered } from 'pele/lazy'
import { type FC, type ReactNode, useEffect, useRef, useState } from 'react'

import { diagramType, drawable, fenceClosed, loadType, type Span } from '@/agora/diagram'
import { cn } from '@/lib/utils'

/**
 * The diagram, or `fallback` — the block as code — while it cannot be drawn: its fence still open, its type's code
 * still loading, its text one Pele refuses, or a drawing that failed.
 */
export const Diagram: FC<{ code: string; span: Span | undefined; fallback: ReactNode; className?: string }> = ({ code, span, fallback, className }) => {
  const type = fenceClosed(code, span) ? diagramType(code) : null
  // Drawn again once its type's code is there.
  const [, setLoads] = useState(0)
  useEffect(() => {
    if (type === null || registered(type)) return
    let live = true
    void loadType(type).then((loaded) => {
      if (loaded && live) setLoads((n) => n + 1)
    })
    return () => {
      live = false
    }
  }, [type])
  const draw = drawable(code, span)
  const [failed, setFailed] = useState<string | null>(null)
  if (!draw || failed === code) return fallback
  return <Drawn code={code} onError={() => setFailed(code)} className={className} />
}

/**
 * Pele's `mount`: drawn to the container's width, again when it changes or the fonts load. Links stay Pele's own —
 * http, https, mailto and tel; `javascript:` never —, labels are text, never HTML. No zoom.
 */
const Drawn: FC<{ code: string; onError: () => void; className?: string }> = ({ code, onError, className }) => {
  const ref = useRef<HTMLDivElement>(null)
  const failed = useRef(onError)
  failed.current = onError
  useEffect(() => {
    const mounted = mount(ref.current!, code, { zoom: false, onError: () => failed.current() })
    return () => mounted.destroy()
  }, [code])
  return <div ref={ref} data-diagram="" className={cn('overflow-x-auto', className)} />
}

/** For `MarkdownText`'s `componentsByLanguage`: the code block's header stays above, with the source to copy. */
export const MermaidDiagram: FC<SyntaxHighlighterProps> = ({ node, components: { Pre, Code }, code }) => (
  <Diagram
    code={code}
    span={node?.position}
    className="aui-md-diagram border-border/50 rounded-b-xl border border-t-0 p-3.5"
    fallback={
      <Pre>
        <Code node={node}>{code}</Code>
      </Pre>
    }
  />
)
