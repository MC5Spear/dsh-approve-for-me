import { execFileSync } from 'node:child_process'
import { globSync } from 'node:fs'

const files = globSync(['*.js', 'src/**/*.js', 'test/**/*.mjs', 'scripts/**/*.mjs'])
for (const file of files) execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' })
console.log('Checked %d JavaScript files.', files.length)
