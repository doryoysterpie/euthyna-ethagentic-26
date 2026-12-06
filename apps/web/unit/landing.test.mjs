import { afterEach, expect, test, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Home from '../app/page.tsx'

vi.mock('../content/claim-limits.md', () => ({ default: '# Claim limits' }))
afterEach(() => vi.unstubAllGlobals())

test('the local run link points to the repository’s Run locally section', () => {
  vi.stubGlobal('React', React)
  const html = renderToStaticMarkup(React.createElement(Home))
  const link = /<a href="([^"]+)">Run the orders locally with the README\.<\/a>/.exec(html)
  const footer = /<a href="([^"]+)">Source repository<\/a>/.exec(html)
  expect(footer).not.toBeNull()
  expect(link?.[1]).toBe(footer[1] + '#run-locally')
})
