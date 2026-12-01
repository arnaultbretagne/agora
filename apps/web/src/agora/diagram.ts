// Whether a ```mermaid block is drawn (docs/specs/assistant-ui.md, "Diagrams"): its fence closed, its diagram type's
// code loaded, and its text one Pele can parse. Anything else stays a code block — a block still streaming, a diagram
// Pele refuses. Pele's lazy entry: each type's code is fetched the first time a block of that type comes.
import { detectType, load, parse, registered, type DiagramType } from 'pele/lazy'
import type { ExtraProps } from 'react-markdown'

/** Where a block lies in its Markdown: the hast element's `position`, lines and columns from 1. */
export type Span = { start: { line: number; column: number }; end: { line: number; column: number } }

/**
 * Whether a fenced block's closing fence is there, from its span and its code (the code element's text, which ends
 * with one newline more than the block's lines). Closed, the span runs from the opening fence to the end of the
 * closing one: one line more than the code's, and never ending at a line's start, a fence being three marks at least.
 * An open block ends with its last line of code, or at the start of the empty line after it. No span: closed.
 */
export function fenceClosed(code: string, span: Span | undefined): boolean {
  if (span === undefined) return true
  const value = code.endsWith('\n') ? code.slice(0, -1) : code
  const lines = value === '' ? 0 : value.split('\n').length
  return span.end.line - span.start.line === lines + 1 && span.end.column > 1
}

type Element = NonNullable<ExtraProps['node']>
type Parent = { children: Element['children'] }

/** A code element's text. */
export const codeText = (code: Element): string => code.children.map((child) => (child.type === 'text' ? child.value : '')).join('')

/**
 * A rehype plugin, for both Markdown renderers: each ```mermaid block's code element says whether its fence is
 * closed, `data-fence="closed"` or `"open"`. A property, not its span: assistant-ui's code blocks are drawn again when
 * their element's properties or text change, never for their span alone — and a fence that closes changes nothing else.
 */
export const rehypeFences = () => (tree: object) => {
  mark(tree as Parent)
}
function mark(parent: Parent): void {
  for (const child of parent.children) {
    if (child.type !== 'element') continue
    const code = child.tagName === 'pre' ? child.children[0] : undefined
    const classes = code?.type === 'element' && code.tagName === 'code' ? code.properties.className : undefined
    if (code?.type === 'element' && Array.isArray(classes) && classes.includes('language-mermaid'))
      code.properties.dataFence = fenceClosed(codeText(code), code.position) ? 'closed' : 'open'
    else mark(child)
  }
}

/** The diagram type Pele reads in a text, or null: none, or a text it refuses outright. */
export function diagramType(code: string): DiagramType | null {
  try {
    return detectType(code)
  } catch {
    return null
  }
}

/** Loads a type's code: true once it is there, false for no type or a fetch that failed. Never throws. */
export const loadType = (type: DiagramType | null): Promise<boolean> => load(type).catch(() => false)

/** Whether a code element is a block whose fence is still open, as `rehypeFences` marked it. */
export const fenceOpen = (code: Element | undefined): boolean => code?.properties.dataFence === 'open'

/**
 * Whether the block is drawn now: closed, its type's code loaded, and Pele parses it. Pele's refusal says nothing:
 * the code block shows it.
 */
export function drawable(code: string, closed: boolean): boolean {
  if (!closed) return false
  const type = diagramType(code)
  if (type === null || !registered(type)) return false
  try {
    parse(code)
    return true
  } catch {
    return false
  }
}
