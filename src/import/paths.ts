import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { home } from '../util.js'

export function inside(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

export function stateDirectory() {
  const state = realpathSync(home)
  if (lstatSync(home).isSymbolicLink()) throw Error('Unsafe GhostMem home')
  return state
}

export function directory(path: string, roots: string[]) {
  if (!isAbsolute(path) || path.includes('\0') || path.split(sep).includes('..')) throw Error('Invalid import directory')
  const real = realpathSync(path)
  const state = stateDirectory()
  if (real === '/' || inside(state, real) || !lstatSync(path).isDirectory()) throw Error('Invalid import directory')
  for (const root of roots) {
    if (!root || root === '/' || !inside(root, real) || !inside(root, resolve(path))) continue
    let current = root
    for (const part of relative(root, path).split(sep)) {
      current = join(current, part)
      if (!lstatSync(current).isDirectory() || realpathSync(current) !== current) throw Error('Unsafe import directory')
    }
    return real
  }
  throw Error('Directory outside allowed roots')
}

export function readRegular(path: string, root: string, limit: number) {
  const before = lstatSync(path)
  if (!before.isFile() || before.nlink !== 1 || before.size > limit || !inside(root, path) || realpathSync(path) !== path)
    throw Error('Unsafe import file')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size || realpathSync(path) !== path)
      throw Error('Import file changed')
    const data = readFileSync(fd)
    if (data.length !== info.size) throw Error('Import file changed')
    return data
  } finally { closeSync(fd) }
}
