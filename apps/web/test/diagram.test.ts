// docs/specs/assistant-ui.md, acceptance case U124 at the unit level: which ```mermaid blocks are drawn, their fences
// marked by `rehypeFences` as both Markdown renderers parse them (remark-gfm). The browser cases are in
// browser/screen.test.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { codeText, diagramType, drawable, fenceOpen, loadType, rehypeFences } from '../src/agora/diagram.ts'

/** The first code block of a Markdown text, as react-markdown hands it to a renderer: its text, its fence closed or not. */
function block(markdown: string): { code: string; closed: boolean } {
  let found: { code: string; closed: boolean } | undefined
  const components: Components = {
    code: ({ node }) => {
      if (found === undefined && node !== undefined) found = { code: codeText(node), closed: !fenceOpen(node) }
      return null
    },
  }
  renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeFences], components }, markdown))
  assert.ok(found, `a code block in ${JSON.stringify(markdown)}`)
  return found
}

const FLOW = 'flowchart LR\n  A[Start] --> B[Done]'
const SEQUENCE = 'sequenceDiagram\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi'

test('U124 a mermaid block whose fence is open, as a message still streaming shows it, is not drawn; the same block closed is', async () => {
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
    const { code, closed } = block(markdown)
    assert.equal(closed, true, name)
    assert.equal(drawable(code, closed), true, name)
  }
  for (const [name, markdown] of Object.entries(open)) {
    const { code, closed } = block(markdown)
    assert.equal(closed, false, name)
    assert.equal(drawable(code, closed), false, name)
  }
  // Another language's block is left unmarked.
  assert.equal(block('```ts\nconst a = 1').closed, true)
  assert.equal(renderToStaticMarkup(createElement(ReactMarkdown, { rehypePlugins: [rehypeFences] }, '```ts\nconst a = 1')).includes('data-fence'), false)
})

test('U124 a mermaid block is drawn once its type’s code is loaded and Pele parses it: before, or invalid, it is not', async () => {
  assert.equal(diagramType(SEQUENCE), 'sequence')
  assert.equal(drawable(SEQUENCE, true), false, 'the sequence diagram’s code not loaded yet')
  assert.equal(await loadType('sequence'), true)
  assert.equal(await loadType('flowchart'), true)
  assert.equal(await loadType(null), false)
  for (const text of [FLOW, SEQUENCE]) assert.equal(drawable(text, true), true, JSON.stringify(text))
  for (const text of ['flowchart LR\n  A[Start] --> B[', 'sequenceDiagram\n  Alice->>', 'not a diagram at all', ''])
    assert.equal(drawable(text, true), false, JSON.stringify(text))
})
