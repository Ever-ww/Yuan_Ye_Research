import { createPythonService } from './python-proxy.mjs'

export function createWriteService() {
  return createPythonService('write', path =>
    /\/(?:import(?:\/preview)?|upload)$/.test(path) ? 101 * 1024 * 1024 : 10 * 1024 * 1024)
}
