import * as fs from 'node:fs'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { hash } from '../util.js'

export class FileConflict extends Error {}

export function errno(error: unknown, ...codes: string[]): boolean {
  return codes.includes((error as NodeJS.ErrnoException).code ?? '')
}

export function stat(path: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(path)
  } catch (error) {
    if (errno(error, 'ENOENT')) return undefined
    throw error
  }
}

export function projectionDirectory(name: string): boolean {
  return (
    /^[a-z0-9_.-]+$/i.test(name) &&
    !['.', '..', '.git', '.ignore', '.rgignore'].includes(name.toLowerCase())
  )
}

function components(rel: string): string[] {
  const parts = rel.split('/')
  if (
    isAbsolute(rel) ||
    parts.some(
      (part) => !part || part === '.' || part === '..' || part.includes('\0'),
    )
  ) {
    throw new FileConflict(`Unsafe projection path ${JSON.stringify(rel)}`)
  }
  return parts
}

function checkDirectory(path: string, info: fs.Stats): void {
  if (!info.isDirectory())
    throw new FileConflict(`Expected a real directory at ${path}`)
}

export function checkRoot(root: string): boolean {
  const info = stat(root)
  if (!info) return false
  checkDirectory(root, info)
  if (fs.realpathSync(root) !== root)
    throw new FileConflict(`Projection root is no longer canonical: ${root}`)
  return true
}

export function checkedPath(root: string, rel: string): string {
  const parts = components(rel)
  const target = join(root, ...parts)
  if (!checkRoot(root)) return target
  let path = root
  for (const part of parts.slice(0, -1)) {
    path = join(path, part)
    const info = stat(path)
    if (!info) break
    checkDirectory(path, info)
  }
  return target
}

export function ensureParents(
  root: string,
  rel: string,
  beforeCreate: () => void,
  afterCreate: () => void,
): void {
  if (!checkRoot(root))
    throw new FileConflict(`Projection root is missing: ${root}`)
  let path = root
  for (const part of components(rel).slice(0, -1)) {
    path = join(path, part)
    const info = stat(path)
    if (info) {
      checkDirectory(path, info)
      continue
    }
    beforeCreate()
    try {
      fs.mkdirSync(path)
    } catch (error) {
      if (!errno(error, 'EEXIST')) throw error
      checkDirectory(path, fs.lstatSync(path))
      continue
    }
    afterCreate()
  }
}

export function readFile(
  root: string,
  rel: string,
): { data: Buffer; hash: string; mode: number } | undefined {
  const path = checkedPath(root, rel)
  const info = stat(path)
  if (!info) return undefined
  if (!info.isFile())
    throw new FileConflict(`Expected a regular file at ${path}`)
  let fd: number
  try {
    fd = fs.openSync(
      path,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    )
  } catch (error) {
    if (errno(error, 'ENOENT')) return undefined
    if (errno(error, 'ELOOP'))
      throw new FileConflict(`Refusing symlink at ${path}`)
    throw error
  }
  try {
    const opened = fs.fstatSync(fd)
    if (!opened.isFile())
      throw new FileConflict(`Expected a regular file at ${path}`)
    const data = fs.readFileSync(fd)
    return { data, hash: hash(data), mode: opened.mode & 0o777 }
  } finally {
    fs.closeSync(fd)
  }
}

export function containsOnly(
  root: string,
  dir: string,
  owns: (rel: string) => boolean,
): boolean {
  const path = checkedPath(root, dir)
  const info = stat(path)
  if (!info) return true
  if (!info.isDirectory()) return false
  return fs.readdirSync(path, { withFileTypes: true }).every((entry) => {
    const rel = `${dir}/${entry.name}`
    return entry.isDirectory()
      ? containsOnly(root, rel, owns)
      : entry.isFile() && owns(rel)
  })
}

export function prune(root: string, file: string, projectionDir: string): void {
  if (!file.startsWith(`${projectionDir}/`)) return
  const base = join(root, projectionDir)
  let dir = dirname(checkedPath(root, file))
  while (dir === base || dir.startsWith(`${base}${sep}`)) {
    const info = stat(dir)
    if (info && !info.isDirectory()) return
    try {
      if (info) fs.rmdirSync(dir)
    } catch (error) {
      if (errno(error, 'ENOTEMPTY', 'EEXIST')) return
      if (!errno(error, 'ENOENT')) throw error
    }
    dir = dirname(dir)
  }
}
