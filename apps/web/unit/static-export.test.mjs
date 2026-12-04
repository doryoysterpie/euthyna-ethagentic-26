import { expect, test } from 'vitest'
import { assertRequests } from '../test/static-export.mjs'

test('outside request diagnostics distinguish hosts with the same path', async () => {
  const site = { origin: 'http://127.0.0.1:8080', asset: async () => undefined }
  const log = [
    { method: 'GET', url: 'https://example.org/audit-probe' },
    { method: 'GET', url: site.origin + '/audit-probe' },
    { method: 'GET', url: 'https://example.org/audit-probe?check=1' },
  ]
  await expect(assertRequests(site, log, [])).rejects.toMatchObject({
    actual: [
      'GET https://example.org/audit-probe',
      'GET http://127.0.0.1:8080/audit-probe',
      'GET https://example.org/audit-probe?check=1',
    ],
  })
})
