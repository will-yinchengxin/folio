import { codeAdapter } from './codeAdapter.js'
import { markdownAdapter } from './markdownAdapter.js'
import { txtAdapter } from './txtAdapter.js'

export function createParserRegistry() {
  const adapters = new Map()
  const registry = {
    register(kind, adapter) {
      if (!kind || typeof adapter?.parse !== 'function') throw new TypeError('无效的文档解析器')
      adapters.set(kind, adapter)
      return registry
    },
    get(kind) { return adapters.get(kind) ?? adapters.get('code') },
  }
  for (const adapter of [markdownAdapter, txtAdapter, codeAdapter]) registry.register(adapter.kind, adapter)
  return registry
}

export const defaultRegistry = createParserRegistry()
