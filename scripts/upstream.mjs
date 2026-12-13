import { writeFileSync, renameSync } from 'node:fs'
import { capture, cliName, archiveUrl, lock, path, fetchFile } from './lib.mjs'

const args = process.argv.slice(2)
const write = args.includes('--write')
const sides = Object.keys(lock)
const selected = args.filter((a) => sides.includes(a))
if (args.some((a) => !sides.includes(a) && !['--strict', '--write'].includes(a)))
  throw new Error('Usage: npm run upstream -- [orca|multica] [--write] [--strict]')
const next = structuredClone(lock)
const api = (route) => JSON.parse(capture('gh', ['api', route]))
const changed = []
for (const [key, pin] of Object.entries(next)) {
  if (selected.length && !selected.includes(key)) continue
  const release = api('repos/' + pin.repo + '/releases/latest')
  const tag = release.tag_name
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || release.prerelease || release.draft)
    throw new Error('Invalid release ' + tag)
  const commit = api('repos/' + pin.repo + '/commits/' + tag).sha
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Invalid commit for ' + pin.repo)
  console.log(pin.repo, pin.tag, '→', tag, commit)
  if (tag === pin.tag) {
    if (commit !== pin.commit) throw new Error('Existing release tag moved. Inspect manually.')
    continue
  }
  changed.push(key)
  if (!write) continue
  pin.tag = tag
  pin.commit = commit
  const file = path('.cache', key + '-' + commit + '.tar.gz')
  pin.sha256 = await fetchFile(archiveUrl(pin), file)
  const entry = key + '-' + commit + '/'
  const read = (member) => capture('tar', ['-xOzf', file, entry + member]).trim()
  const pkg = JSON.parse(read('package.json'))
  const manager = pkg.packageManager.match(/^pnpm@(\d+\.\d+\.\d+)(?:\+.*)?$/)
  if (!manager) throw new Error('Review changed package manager')
  pin.pnpm = manager[1]
  if (key === 'orca') {
    pin.bun = read('config/.bun-version')
    if (!/^\d+\.\d+\.\d+$/.test(pin.bun)) throw new Error('Review Bun pin')
  } else {
    const asset = release.assets.find((a) => a.name === cliName(pin))
    if (!/^sha256:[0-9a-f]{64}$/.test(asset?.digest)) throw new Error('Missing CLI checksum')
    pin.cliSha256 = asset.digest.slice(7)
  }
}
if (changed.length && write) {
  writeFileSync(path('versions.json.next'), JSON.stringify(next, null, 2) + '\n')
  renameSync(path('versions.json.next'), path('versions.json'))
  console.log(
    'Updated pins. Review upstream changes and licenses before setup. Use a clean checkout.'
  )
} else if (changed.length) {
  console.log('Update available. Run npm run upstream -- --write to stage new pins.')
  if (process.argv.includes('--strict')) process.exitCode = 1
} else console.log('Upstream versions match.')
