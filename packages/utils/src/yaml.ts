import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'

import { parse, stringify } from 'yaml'

export async function readYaml<T>(path: string): Promise<T> {
  const content = await readFile(path, 'utf-8')
  return parse(content) as T
}

/**
 * Write `data` as YAML, atomically: the content goes to a sibling temp file which is then renamed
 * over `path`. A plain `writeFile` truncates and rewrites in place, so two overlapping writers — a
 * `quimby serve` poll cycle and a CLI command, both saving state or the workspace registry — could
 * interleave into a torn file (one write's tail left after the other's content) that no longer
 * parses. A rename replaces the file whole, so a reader sees one complete version or the other.
 */
export async function writeYaml(path: string, data: unknown): Promise<void> {
  const content = stringify(data, { lineWidth: 0 })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, 'utf-8')
    await rename(temp, path)
  } catch (err) {
    await rm(temp, { force: true })
    throw err
  }
}
