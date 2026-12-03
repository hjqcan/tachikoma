// Keep pi's SDK, resources and declarations together. Consumers resolve its patched
// dependencies from core, including when another version is installed at their root.
import { $ } from 'bun';
import assert from 'node:assert/strict';
import { existsSync, renameSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

const core = resolve(import.meta.dir, '..');
const { dependencies, devDependencies } = await Bun.file(join(core, 'package.json')).json();
const { overrides } = await Bun.file(resolve(core, '../../package.json')).json();
const mcp = '@earendil-works/pi-mcp';

async function installSdkPackage(name: string, output: string) {
  const source = dirname(dirname(Bun.resolveSync(name, core)));
  const target = join(output, 'node_modules', name);
  const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, devDependencies[name]);

  for (const [dependency, version] of Object.entries<string>(pkg.dependencies)) {
    const expected = overrides[dependency] ?? version;
    if (dependency === mcp) {
      assert.equal(version, devDependencies[mcp]);
    } else {
      assert.equal(
        dependencies[dependency],
        expected,
        name + ' needs ' + dependency + '@' + expected
      );
      pkg.dependencies[dependency] = expected;
    }
  }

  // The upstream CLI and RPC bundles inline the old Windows process launcher.
  // The upstream distribution also includes equivalent unbundled entry points.
  const files = new Set<string>([...pkg.files, 'package.json', 'README.md', 'LICENSE']);
  await cp(source, target, {
    recursive: true,
    filter: (path) => {
      const rel = relative(source, path);
      if (!rel) return true;
      const parts = rel.split(sep);
      return (
        files.has(parts[0] ?? '') &&
        !parts.includes('node_modules') &&
        rel !== join('dist', 'bundle')
      );
    },
  });
  if (name !== mcp) {
    pkg.bin.pi = 'dist/cli.js';
    pkg.exports['./rpc-entry'].import = './dist/rpc-entry.js';
  }
  await copyFile(join(core, 'licenses/pi-LICENSE'), join(target, 'LICENSE'));
  await writeFile(join(target, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
}

const cache = join(core, '.cache');
await mkdir(cache, { recursive: true });
const build = await mkdtemp(join(cache, 'build-'));
const staged = join(build, 'dist');
const dist = join(core, 'dist');
const previous = join(build, 'previous');
try {
  await $`tsc -p tsconfig.build.json --outDir ${staged} --tsBuildInfoFile ${join(build, 'types.tsbuildinfo')}`.cwd(
    core
  );
  await $`bun build ./src/index.ts --outdir ${staged} --target bun --external '@earendil-works/pi-*' --external typebox --external goodmemory --external 'goodmemory/*'`.cwd(
    core
  );
  for (const name of ['@earendil-works/pi-coding-agent', mcp]) {
    await installSdkPackage(name, staged);
  }
  await cp(join(core, 'licenses/cindy'), join(staged, 'licenses/cindy'), { recursive: true });

  // Keep the last working build available while the compiler and SDK copy run.
  try {
    renameSync(dist, previous);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    renameSync(staged, dist);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A concurrent builder may already have installed its complete tree.
    if (code !== 'EEXIST' && code !== 'ENOTEMPTY') {
      if (!existsSync(dist) && existsSync(previous)) renameSync(previous, dist);
      throw error;
    }
  }
} finally {
  await rm(build, { recursive: true, force: true });
}
