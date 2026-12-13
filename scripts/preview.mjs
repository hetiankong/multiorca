import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'
import { path, json } from './lib.mjs'

// The three native surfaces are captured separately by Chromium. Keep their original pixels.
const dir = resolve(process.argv[2])
const report = json(join(dir, 'result.json'))
assert.equal(report.ok, true, 'Requires a successful smoke run')
assert.equal(report.checks.switching.sameShell, true)
const images = ['05-split-orca.png', '06-split-multica.png', '04-split-switcher.png'].map(
  (name) => {
    const image = readFileSync(join(dir, name))
    return {
      width: image.readUInt32BE(16),
      height: image.readUInt32BE(20),
      src: 'data:image/png;base64,' + image.toString('base64')
    }
  }
)
const [orca, multi, bar] = images
assert.equal(multi.width * 2, orca.width)
assert.equal(orca.width, bar.width)
assert.equal(multi.height + bar.height, orca.height)
const layer = (img, x, y) =>
  '<image x="' +
  x +
  '" y="' +
  y +
  '" width="' +
  img.width +
  '" height="' +
  img.height +
  '" href="' +
  img.src +
  '"/>'
const svg = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
    orca.width +
    ' ' +
    orca.height +
    '" width="1440" height="900">',
  '<title>MultiOrca split workspace — three native Chromium surfaces at their recorded bounds</title>',
  layer(orca, 0, 0),
  layer(multi, multi.width, bar.height),
  layer(bar, 0, 0),
  '</svg>'
]
mkdirSync(path('docs'), { recursive: true })
writeFileSync(path('docs/split.svg'), svg.join('\n') + '\n')
