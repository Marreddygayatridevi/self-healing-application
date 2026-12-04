import { readdir, readFile } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join, relative, resolve } from 'node:path'

export type PackageManager = 'npm' | 'pnpm' | 'yarn'
export type ProjectPackage = {
  directory: string
  relativeDirectory: string
  packageManager: PackageManager
  scripts: Record<string, string>
}

type PackageManifest = {
  packageManager?: string
  scripts?: Record<string, string>
  workspaces?: unknown
}

const ignoredDirectories = new Set([
  '.git', '.next', '.turbo', '.vite', 'build', 'coverage', 'dist', 'node_modules', 'vendor',
])
const maximumDepth = 3
const maximumPackages = 40

async function readManifest(directory: string): Promise<PackageManifest | null> {
  try {
    return JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as PackageManifest
  } catch {
    return null
  }
}

async function findPackageDirectories(root: string, directory = root, depth = 0, found: string[] = []): Promise<string[]> {
  if (found.length >= maximumPackages || depth > maximumDepth) return found
  const manifest = await readManifest(directory)
  if (manifest) found.push(directory)
  if (depth === maximumDepth || found.length >= maximumPackages) return found

  let entries: Dirent<string>[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || ignoredDirectories.has(entry.name)) continue
    await findPackageDirectories(root, join(directory, entry.name), depth + 1, found)
    if (found.length >= maximumPackages) break
  }
  return found
}

async function selectPackageManager(directory: string, manifest: PackageManifest): Promise<PackageManager | null> {
  const fileNames = new Set(await readdir(directory).catch(() => []))
  if (fileNames.has('package-lock.json')) return 'npm'
  if (fileNames.has('pnpm-lock.yaml')) return 'pnpm'
  if (fileNames.has('yarn.lock')) return 'yarn'

  const declared = manifest.packageManager?.split('@')[0]
  if (declared === 'npm' || declared === 'pnpm' || declared === 'yarn') return declared
  return declared ? null : 'npm'
}

/**
 * Finds a deliberately bounded set of Node projects. The directory walk excludes
 * generated/dependency folders and is capped so a repository cannot turn project
 * discovery into an unbounded filesystem scan.
 */
export async function discoverNodeProjects(sourceDirectory: string): Promise<ProjectPackage[]> {
  const root = resolve(sourceDirectory)
  const directories = [...new Set(await findPackageDirectories(root))]
  const manifests = await Promise.all(directories.map(async (directory) => ({ directory, manifest: await readManifest(directory) })))
  const rootManifest = manifests.find(({ directory }) => directory === root)?.manifest
  const hasWorkspaceChildren = Boolean(rootManifest?.workspaces) && manifests.some(({ directory }) => directory !== root)
  const projects: ProjectPackage[] = []

  for (const { directory, manifest } of manifests) {
    // A workspace root normally delegates its scripts to its child packages.
    // Skipping it prevents the same child checks from being run twice.
    if (!manifest || (hasWorkspaceChildren && directory === root)) continue
    const packageManager = await selectPackageManager(directory, manifest)
    if (!packageManager) continue
    projects.push({
      directory,
      // Docker receives this as a Linux container path, even while the worker
      // itself runs on Windows.
      relativeDirectory: (relative(root, directory) || '.').split('\\').join('/'),
      packageManager,
      scripts: manifest.scripts ?? {},
    })
  }
  return projects
}

export function packageManagerCommand(packageManager: PackageManager, script: string) {
  if (packageManager === 'npm') return `npm run ${script}`
  if (packageManager === 'pnpm') return `corepack pnpm run ${script}`
  return `corepack yarn run ${script}`
}

export function dependencyCommand(packageManager: PackageManager, hasLockFile: boolean) {
  // Lifecycle scripts are deliberately disabled during dependency preparation.
  // Repository scripts execute only later, in the separate network-isolated
  // verification container.
  if (packageManager === 'npm') {
    return hasLockFile
      ? 'npm ci --ignore-scripts --no-audit --no-fund --fetch-retries=2 --fetch-timeout=60000 --loglevel=verbose'
      : 'npm install --ignore-scripts --no-audit --no-fund --fetch-retries=2 --fetch-timeout=60000 --loglevel=verbose'
  }
  if (packageManager === 'pnpm') return hasLockFile ? 'corepack pnpm install --frozen-lockfile --ignore-scripts' : 'corepack pnpm install --ignore-scripts'
  return hasLockFile ? 'corepack yarn install --immutable --ignore-scripts' : 'corepack yarn install --ignore-scripts'
}

export async function packageHasLockFile(project: ProjectPackage) {
  const fileNames = new Set(await readdir(project.directory).catch(() => []))
  return project.packageManager === 'npm'
    ? fileNames.has('package-lock.json')
    : project.packageManager === 'pnpm'
      ? fileNames.has('pnpm-lock.yaml')
      : fileNames.has('yarn.lock')
}
