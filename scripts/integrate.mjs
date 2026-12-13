import { integrateOrca } from './orca.mjs'
import { integrateMultica } from './multica.mjs'
import { path, lock, sha256 } from './lib.mjs'

for (const [name, pin] of Object.entries(lock)) {
  if ((await sha256(path('.cache', name + '.tgz'))) !== pin.sha256)
    throw new Error('Source checksum changed: ' + name + '. Run setup before continuing.')
}
integrateOrca()
integrateMultica()
