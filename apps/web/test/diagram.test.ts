// docs/specs/assistant-ui.md, acceptance case U123 at the unit level: which ```mermaid blocks are drawn, their spans
// given by react-markdown as both Markdown renderers parse them (remark-gfm). The browser cases are in
// browser/screen.test.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { diagramType, drawable, fenceClosed, loadType, type Span } from '../src/agora/diagram.ts'

/** The first code block of a Markdown text, as react-markdown hands it to a renderer: its text and its span. */
function block(markdown: string): { code: string; span: Span | undefined } {
  let found: { code: string; span: Span | undefined } | undefined
  const components: Components = {
    code: ({ node }) => {
      if (found === undefined && node !== undefined)
        found = { code: node.children.map((child) => (child.type === 'text' ? child.value : '')).join(''), span: node.position }
      return null
    },
  }
  renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm], components }, markdown))
  assert.ok(found, `a code block in ${JSON.stringify(markdown)}`)
  return found
}

const FLOW = 'flowchart LR\n  A[Start] --> B[Done]'
const SEQUENCE = 'sequenceDiagram\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi'

test('U123 a mermaid block whose fence is open, as a message still streaming shows it, is not drawn; the same block closed is', async () => {
  assert.equal(await loadType('flowchart'), true)
  const closed = {
    'closed, text after': `Here:\n\`\`\`mermaid\n${FLOW}\n\`\`\`\nThat is all.`,
    'closed, at the end': `Here:\n\`\`\`mermaid\n${FLOW}\n\`\`\``,
    'closed, spaces after the fence': `\`\`\`mermaid\n${FLOW}\n\`\`\`   \n`,
    'closed by tildes': `~~~mermaid\n${FLOW}\n~~~\n`,
    'closed, in a list': `- a step\n\n  \`\`\`mermaid\n  ${FLOW.replace('\n', '\n  ')}\n  \`\`\`\n`,
    'closed, in a quote': `> \`\`\`mermaid\n> ${FLOW.replace('\n', '\n> ')}\n> \`\`\`\n`,
  }
  const open = {
    'open, at its last line': `Here:\n\`\`\`mermaid\n${FLOW}`,
    'open, after a newline': `Here:\n\`\`\`mermaid\n${FLOW}\n`,
    'open, after an empty line': `Here:\n\`\`\`mermaid\n${FLOW}\n\n`,
    'open, spaces on its last line': `Here:\n\`\`\`mermaid\n${FLOW}\n   `,
    'open, its fence half written': `Here:\n\`\`\`mermaid\n${FLOW}\n\`\``,
    'open, in a list': `- a step\n\n  \`\`\`mermaid\n  ${FLOW.replace('\n', '\n  ')}\n`,
    'open, in a quote': `> \`\`\`mermaid\n> ${FLOW.replace('\n', '\n> ')}\n> `,
    'open, nothing after its info string': 'Here:\n```mermaid\n',
  }
  for (const [name, markdown] of Object.entries(closed)) {
    const { code, span } = block(markdown)
    assert.equal(fenceClosed(code, span), true, name)
    assert.equal(drawable(code, span), true, name)
  }
  for (const [name, markdown] of Object.entries(open)) {
    const { code, span } = block(markdown)
    assert.equal(fenceClosed(code, span), false, name)
    assert.equal(drawable(code, span), false, name)
  }
})

test('U123 a mermaid block is drawn once its type’s code is loaded and Pele parses it: before, or invalid, it is not', async () => {
  assert.equal(diagramType(SEQUENCE), 'sequence')
  assert.equal(drawable(SEQUENCE, undefined), false, 'the sequence diagram’s code not loaded yet')
  assert.equal(await loadType('sequence'), true)
  assert.equal(await loadType('flowchart'), true)
  assert.equal(await loadType(null), false)
  for (const text of [FLOW, SEQUENCE]) assert.equal(drawable(text, undefined), true, JSON.stringify(text))
  for (const text of ['flowchart LR\n  A[Start] --> B[', 'sequenceDiagram\n  Alice->>', 'not a diagram at all', ''])
    assert.equal(drawable(text, undefined), false, JSON.stringify(text))
})
