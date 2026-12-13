import { join } from 'node:path'
import { orca, run, env, requireMac } from './lib.mjs'
requireMac()
const settings = env('orca')
delete settings.ORCA_BACKGROUND_LAUNCH
run(
  join(orca, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
  [orca],
  orca,
  settings
)
