import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { orca, path, run } from './lib.mjs'

const set = path('.cache/MultiOrca.iconset')
mkdirSync(set, { recursive: true })
run('swift', [path('scripts/brand.swift'), set])
run('iconutil', ['-c', 'icns', set, '-o', join(orca, 'resources/build/icon.icns')])
copyFileSync(join(set, 'icon_512x512@2x.png'), join(orca, 'resources/icon.png'))
copyFileSync(join(set, 'icon_512x512@2x.png'), join(orca, 'resources/build/icon.png'))
