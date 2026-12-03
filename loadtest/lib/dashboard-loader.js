// Lets Node import the dashboard's (heysasareact) service files as they are: adds the .js/.jsx extensions Vite
// resolves on its own, and swaps src/lib/supabase.js for a client pointed at the LOCAL emulator with a browser
// (non-service) key, so the emulator applies the signed-in user's 8 s statement timeout.
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const SHIM = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'dashboard-supabase-shim.js')).href
const BACKEND_MODULES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../node_modules/')

export async function resolve(specifier, context, next) {
  if (context.parentURL?.includes('/heysasareact/src/')) {
    if (/\/lib\/supabase(\.js)?$/.test(specifier)) return { url: SHIM, shortCircuit: true }
    if (specifier.startsWith('.')) {
      const base = fileURLToPath(new URL(specifier, context.parentURL))
      for (const ext of ['', '.js', '.jsx', '/index.js']) {
        if (existsSync(base + ext) && (ext || path.extname(base))) return { url: pathToFileURL(base + ext).href, shortCircuit: true }
      }
    }
    if (specifier.startsWith('@supabase/')) return next(specifier, { ...context, parentURL: pathToFileURL(BACKEND_MODULES).href })
  }
  return next(specifier, context)
}

// Vite fills import.meta.env at build time; here it is an empty object (no backend URL, no keys).
export async function load(url, context, next) {
  const result = await next(url, context)
  if (url.includes('/heysasareact/src/') && result.source) {
    const source = String(result.source).replaceAll('import.meta.env', '({})')
    return { ...result, format: 'module', source, shortCircuit: true }
  }
  return result
}
