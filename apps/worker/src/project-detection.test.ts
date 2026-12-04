import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dependencyCommand, discoverNodeProjects, packageManagerCommand } from './project-detection.js'

async function fixture(files: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), 'rebound-detection-'))
  await Promise.all(Object.entries(files).map(async ([name, content]) => {
    const path = join(directory, name)
    const parent = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')))
    if (parent !== directory) await (await import('node:fs/promises')).mkdir(parent, { recursive: true })
    await writeFile(path, content)
  }))
  return directory
}

async function withFixture(files: Record<string, string>, verify: (directory: string) => Promise<void>) {
  const directory = await fixture(files)
  try { await verify(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

test('detects a root npm project and uses npm ci with its lock file', async () => {
  await withFixture({ 'package.json': '{"scripts":{"test":"vitest"}}', 'package-lock.json': '{}' }, async (directory) => {
    const [project] = await discoverNodeProjects(directory)
    assert.equal(project.packageManager, 'npm')
    assert.equal(
      dependencyCommand(project.packageManager, true),
      'npm ci --ignore-scripts --no-audit --no-fund --fetch-retries=2 --fetch-timeout=60000 --loglevel=verbose',
    )
    assert.equal(packageManagerCommand(project.packageManager, 'test'), 'npm run test')
  })
})

test('detects pnpm and Yarn lock files', async () => {
  await withFixture({
    'apps/web/package.json': '{"scripts":{"build":"vite build"}}',
    'apps/web/pnpm-lock.yaml': 'lockfileVersion: 9',
    'packages/site/package.json': '{"scripts":{"lint":"eslint ."}}',
    'packages/site/yarn.lock': '',
  }, async (directory) => {
    const projects = await discoverNodeProjects(directory)
    assert.deepEqual(projects.map((project) => [project.relativeDirectory, project.packageManager]), [
      ['apps/web', 'pnpm'], ['packages/site', 'yarn'],
    ])
  })
})

test('skips a workspace root so nested packages are not executed twice', async () => {
  await withFixture({
    'package.json': '{"workspaces":["apps/*"],"scripts":{"test":"npm -ws test"}}',
    'apps/api/package.json': '{"scripts":{"test":"node --test"}}',
    'apps/api/package-lock.json': '{}',
  }, async (directory) => {
    const projects = await discoverNodeProjects(directory)
    assert.equal(projects.length, 1)
    assert.equal(projects[0].relativeDirectory, 'apps/api')
  })
})

test('returns no projects for an unsupported repository', async () => {
  await withFixture({ 'README.md': '# Python service', 'src/main.py': 'print("hello")' }, async (directory) => {
    assert.deepEqual(await discoverNodeProjects(directory), [])
  })
})
