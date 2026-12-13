import { mkdirSync } from 'node:fs'
import { fetchFile, path, json, run, requireMac } from './lib.mjs'

requireMac()
for (const [name, pin] of Object.entries(json(path('scripts/rust.json')))) {
  const file = path('.cache', name + '.tar.xz')
  const directory = path('.cache/rust', name)
  await fetchFile(pin.url, file, pin.sha256)
  mkdirSync(directory, { recursive: true })
  run('tar', ['-xf', file, '--strip-components=1', '-C', directory])
  run('sh', ['install.sh', '--prefix=' + path('.tools/rust'), '--disable-ldconfig'], directory)
}
