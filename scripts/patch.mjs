import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { lock, path, run } from './lib.mjs'

export function once(input, before, after) {
  const index = input.indexOf(before)
  if (!before || index < 0 || input.lastIndexOf(before) !== index)
    throw new Error('Upstream anchor is missing or ambiguous: ' + before.slice(0, 100))
  return input.slice(0, index) + after + input.slice(index + before.length)
}

export function span(input, start, end, replacement) {
  const a = input.indexOf(start),
    b = input.indexOf(end, a + start.length)
  if (a < 0 || b < 0 || a !== input.lastIndexOf(start))
    throw new Error('Upstream block changed: ' + start)
  return input.slice(0, a) + replacement + input.slice(b)
}

// Start each patch from the same verified source, so repeated builds never stack edits.
export function patch(name, edits) {
  const folder = path('.build', name),
    pin = lock[name]
  const stamp = join(folder, '.revision')
  if (!existsSync(stamp) || readFileSync(stamp, 'utf8').trim() !== pin.commit)
    throw new Error('Missing or stale sources. Run npm run setup.')
  const entries = Object.keys(edits).map((f) => name + '-' + pin.commit + '/' + f)
  run('tar', [
    '-xzf',
    path('.cache', name + '.tgz'),
    '--strip-components=1',
    '-C',
    folder,
    ...entries
  ])
  for (const [file, edit] of Object.entries(edits)) {
    const target = join(folder, file)
    try {
      const changed = edit(readFileSync(target, 'utf8'))
      const note = 'Modified by MultiOrca for the integrated macOS build.'
      writeFileSync(
        target,
        file.endsWith('.json')
          ? changed
          : changed.startsWith('#!')
            ? changed.replace('\n', '\n' + (file.endsWith('.mjs') ? '// ' : '# ') + note + '\n')
            : '// ' + note + '\n' + changed
      )
    } catch (e) {
      throw new Error(file + ': ' + e.message)
    }
  }
}
