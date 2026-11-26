import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createApp } from './app.js'

describe('API responses are never cached', () => {
  it('sends no-store and varies on Authorization (a cached 304 must not replay another account’s session token)', async () => {
    const server = createApp().listen(0)
    try {
      const { port } = server.address() as AddressInfo
      const res = await fetch(`http://127.0.0.1:${port}/api/health`)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('vary')).toMatch(/Authorization/i)
    } finally {
      server.close()
    }
  })
})
