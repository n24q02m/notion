import { chmod, cp, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const projectRoot = join(__dirname, '..')

const CLI_SHIM = `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
if (args[0] === '--version' || args[0] === '-V') {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf-8'))
    console.log(\`notion \${pkg.version ?? '0.0.0'}\`)
  } catch {
    console.log('notion 0.0.0')
  }
  process.exit(0)
}

const { runMain } = await import('./cli-main.mjs')
await runMain(args)
`

async function build() {
  await esbuild.build({
    entryPoints: [join(projectRoot, 'src/main.ts')],
    bundle: true,
    minify: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    outfile: 'bin/cli-main.mjs',
    banner: {
      js: "import { createRequire } from 'module';const require = createRequire(import.meta.url);"
    },
    external: [
      'util',
      '@notionhq/client',
      '@modelcontextprotocol/server',
      '@modelcontextprotocol/node',
      '@n24q02m/hull'
    ]
  })

  await writeFile(join(projectRoot, 'bin/cli.mjs'), CLI_SHIM, 'utf-8')

  // Make the output files executable
  await chmod('./bin/cli.mjs', 0o755)
  await chmod('./bin/cli-main.mjs', 0o755)

  // Copy docs to build folder for resources
  await cp(join(projectRoot, 'src/docs'), join(projectRoot, 'build/src/docs'), { recursive: true })

  console.log('CLI built successfully: bin/cli.mjs -> bin/cli-main.mjs')
  console.log('Documentation copied to build/src/docs/')
}

build().catch((err) => {
  console.error('Build failed:', err)
  process.exit(1)
})
