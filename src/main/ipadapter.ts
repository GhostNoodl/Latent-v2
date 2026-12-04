import { storageBoundary } from './storage-locations';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { AppPaths } from '../shared/types';
import { CHARACTER_RELEASE, IPADAPTER_RELEASE } from '../shared/ipadapter-release';
import type { CharacterFiles, IPAdapterCharacterStatus } from '../shared/ipadapter-types';
import {
  ipAdapterBundleSchema,
  type IPAdapterModelValidation,
  type IPAdapterStatus,
  type ReviewedIPAdapterBundle,
} from '../shared/ipadapter-types';
import { assistantHash, downloadAssistantAsset, type AssistantAsset } from './assistant-download';
import { inspectSafeTensors } from './models';
import { withReviewedAssetLock } from './reviewed-asset-lock';
import { containedPath, runtimeEnvironment, validateRuntimePaths } from './runtime-config';

export function ipAdapterPaths(paths: AppPaths) {
  const cache = path.join(paths.cache, 'ipadapter');
  const runtime = path.join(paths.runtime, 'ipadapter');
  return {
    cache,
    weights: path.join(cache, 'weights'),
    code: path.join(cache, 'code'),
    licenses: path.join(cache, 'licenses'),
    stageMarker: path.join(cache, 'staged.json'),
    runtime,
    marker: path.join(runtime, 'installed.json'),
    liveCode: path.join(paths.root, 'custom_nodes', IPADAPTER_RELEASE.customNodeDirectory),
  };
}
function guard(paths: AppPaths, target: string) {
  validateRuntimePaths(paths);
  containedPath(storageBoundary(paths, target), target);
  for (
    let current = path.resolve(target);
    current !== storageBoundary(paths, target);
    current = path.dirname(current)
  ) {
    try {
      if (fs.lstatSync(current).isSymbolicLink())
        throw new Error('The style files can’t live behind a shortcut or linked folder.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
async function directory(paths: AppPaths, filename: string) {
  guard(paths, filename);
  await fs.promises.mkdir(filename, { recursive: true });
  guard(paths, filename);
}
async function verifyFile(
  paths: AppPaths,
  filename: string,
  expected: Pick<AssistantAsset, 'bytes' | 'sha256'>,
  signal?: AbortSignal,
  allowOwnedLink = false,
) {
  guard(paths, filename);
  const stat = await fs.promises.lstat(filename);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (!allowOwnedLink && stat.nlink !== 1) ||
    stat.size !== expected.bytes ||
    (await assistantHash(filename, signal)) !== expected.sha256
  )
    throw new Error(`A style file is missing or damaged (${path.basename(filename)}). Use Repair.`);
}

export function inspectIPAdapterHeader(
  header: Record<string, any>,
  headerBytes: number,
  role: 'adapter' | 'clip-vision',
): IPAdapterModelValidation {
  const tensors = Object.entries(header).filter(([name]) => name !== '__metadata__');
  const adapter = role === 'adapter';
  const shapes: Record<string, number[]> = adapter
    ? {
        'image_proj.latents': [1, 16, 1280],
        'image_proj.proj_in.weight': [1280, 1280],
        'image_proj.proj_out.weight': [2048, 1280],
        'ip_adapter.1.to_k_ip.weight': [640, 2048],
      }
    : {
        'vision_model.embeddings.patch_embedding.weight': [1280, 3, 14, 14],
        'vision_model.embeddings.position_embedding.weight': [257, 1280],
        'vision_model.encoder.layers.31.layer_norm1.weight': [1280],
        'visual_projection.weight': [1024, 1280],
      };
  if (
    headerBytes !== (adapter ? 19776 : 64184) ||
    tensors.length !== (adapter ? 191 : 521) ||
    Object.entries(shapes).some(([name, shape]) => JSON.stringify(header[name]?.shape) !== JSON.stringify(shape))
  )
    throw new Error('A style file is damaged. Use Repair.');
  if (
    tensors.some(
      ([, tensor]) =>
        !Array.isArray(tensor.shape) ||
        tensor.shape.some((value: unknown) => !Number.isSafeInteger(value) || (value as number) < 1) ||
        typeof tensor.dtype !== 'string',
    )
  )
    throw new Error('A style file is damaged. Use Repair.');
  const dtypes = [...new Set(tensors.map(([, tensor]) => tensor.dtype as string))].sort();
  const parameters = tensors
    .reduce(
      (sum, [, tensor]) => sum + tensor.shape.reduce((count: bigint, size: number) => count * BigInt(size), 1n),
      0n,
    )
    .toString();
  if (
    JSON.stringify(dtypes) !== JSON.stringify(adapter ? ['F16'] : ['F32', 'I64']) ||
    parameters !== (adapter ? '423748864' : '632077057')
  )
    throw new Error('A style file is damaged. Use Repair.');
  return {
    format: 'safetensors',
    architecture: adapter ? 'ipadapter-plus-sdxl-vit-h' : 'clip-vision-vit-h-14',
    headerBytes,
    tensorCount: tensors.length,
    dtypes,
    parameters,
  };
}
export async function inspectIPAdapterFile(filename: string, role: 'adapter' | 'clip-vision') {
  await inspectSafeTensors(filename);
  const file = await fs.promises.open(filename, 'r');
  try {
    const initial = Buffer.alloc(8);
    await file.read(initial, 0, 8, 0);
    const headerBytes = Number(initial.readBigUInt64LE());
    if (!Number.isSafeInteger(headerBytes) || headerBytes < 1 || headerBytes > 1024 * 1024)
      throw new Error('A style file is damaged. Use Repair.');
    const bytes = Buffer.alloc(headerBytes);
    await file.read(bytes, 0, headerBytes, 8);
    return inspectIPAdapterHeader(JSON.parse(bytes.toString()), headerBytes, role);
  } finally {
    await file.close();
  }
}

export async function probeIPAdapterDependencies(
  paths: AppPaths,
  signal?: AbortSignal,
): Promise<ReviewedIPAdapterBundle['dependencies']> {
  guard(paths, paths.python);
  const source =
    "import importlib.metadata as m,json; print(json.dumps({n:m.version(n) for n in ('torch','torchvision','einops','Pillow','safetensors')}))";
  const checked = await new Promise<Record<string, string>>((resolve, reject) => {
    const child = spawn(paths.python, ['-I', '-B', '-c', source], {
      cwd: paths.root,
      env: runtimeEnvironment(paths),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let text = '';
    let done = false;
    const finish = (error?: Error, result?: Record<string, string>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(result!);
    };
    const abort = () => {
      child.kill();
      finish(new Error('Setup canceled.'));
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('The engine took too long to answer. Try again.'));
    }, 15000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', chunk => {
      text += chunk.toString();
      if (text.length > 8192) {
        child.kill();
        finish(new Error('The engine gave an odd answer. Try again.'));
      }
    });
    child.once('error', error => finish(error));
    child.once('close', code => {
      if (code !== 0)
        finish(new Error('The engine is missing something the style tools need. Repair the engine in Settings.'));
      else {
        try {
          finish(undefined, JSON.parse(text));
        } catch {
          finish(new Error('The engine gave an odd answer. Try again.'));
        }
      }
    });
  });
  // Any engine Latent ships has these; the versions are only written down, not pinned.
  for (const name of Object.keys(IPADAPTER_RELEASE.runtimeTarget.dependencies))
    if (typeof checked[name] !== 'string' || !checked[name])
      throw new Error(`The engine is missing ${name}, which the style tools need. Repair the engine in Settings.`);
  return checked as ReviewedIPAdapterBundle['dependencies'];
}

/** Exclusive same-volume publication with recovery for our own interrupted link. */
export async function publishIPAdapterModel(
  paths: AppPaths,
  staging: string,
  target: string,
  asset: Pick<AssistantAsset, 'bytes' | 'sha256'>,
  isStopped: () => boolean,
  signal?: AbortSignal,
) {
  const stopped = () => {
    signal?.throwIfAborted();
    if (!isStopped()) throw new Error('The engine has to be stopped to finish setting up the style tools.');
  };
  stopped();
  guard(paths, staging);
  await directory(paths, path.dirname(target));
  guard(paths, target);
  const sourceStat = await fs.promises.lstat(staging).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  const targetStat = await fs.promises.lstat(target).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (targetStat) {
    const ownedPair = Boolean(
      sourceStat &&
      sourceStat.nlink === 2 &&
      targetStat.nlink === 2 &&
      sourceStat.dev === targetStat.dev &&
      sourceStat.ino === targetStat.ino,
    );
    await verifyFile(paths, target, asset, signal, ownedPair);
    if (sourceStat) {
      await verifyFile(paths, staging, asset, signal, ownedPair);
      stopped();
      await fs.promises.unlink(staging);
    }
    return;
  }
  await verifyFile(paths, staging, asset, signal);
  stopped();
  await fs.promises.link(staging, target);
  await fs.promises.unlink(staging);
}

const READY = 'Ready to use.';
export class IPAdapterService {
  private files;
  private current: IPAdapterStatus;
  private pending?: Promise<ReviewedIPAdapterBundle>;
  private controller?: AbortController;
  private disposed = false;
  private verified?: { key: string; bundle: ReviewedIPAdapterBundle };
  private characterPending?: Promise<void>;
  private characterController?: AbortController;
  private characterChecked?: string;
  constructor(
    private paths: AppPaths,
    private changed: () => void,
    private isEngineStopped: () => boolean,
  ) {
    this.files = ipAdapterPaths(paths);
    for (const filename of Object.values(this.files)) guard(paths, filename);
    const active = this.receipt(this.files.marker, 'active');
    const staged = this.receipt(this.files.stageMarker, 'staged');
    this.current = {
      state: active ? 'ready' : staged ? 'staged' : 'not-installed',
      message: active
        ? READY
        : staged
          ? 'Downloaded. Press Finish setup.'
          : 'Not set up yet. It’s a one-time 3.4 GB download.',
      bundle: active ?? staged,
      character: this.characterPresent()
        ? { state: 'ready', message: READY }
        : { state: 'not-installed', message: 'Not set up yet. It’s a one-time 5.1 GB download.' },
    };
  }
  private characterFile(model: (typeof CHARACTER_RELEASE.models)[number]) {
    return path.join(this.paths.models, model.directory, model.filename);
  }
  /** Quick look: both Character files are in place at their full size. */
  private characterPresent() {
    try {
      return CHARACTER_RELEASE.models.every(model => {
        const filename = this.characterFile(model);
        guard(this.paths, filename);
        const stat = fs.lstatSync(filename);
        return stat.isFile() && !stat.isSymbolicLink() && stat.size === model.bytes;
      });
    } catch {
      return false;
    }
  }
  private characterFingerprint() {
    try {
      return CHARACTER_RELEASE.models
        .map(model => {
          const stat = fs.statSync(this.characterFile(model), { bigint: true });
          return `${stat.size}|${stat.mtimeNs}|${stat.ino}`;
        })
        .join('\n');
    } catch {
      return undefined;
    }
  }
  private setCharacter(character: IPAdapterCharacterStatus) {
    this.update({ character });
  }
  /** Downloads the two Character files and puts them where the engine looks. No engine restart needed. */
  async setupCharacter(): Promise<void> {
    if (this.disposed) throw new Error('Latent is closing.');
    if (this.characterPending) throw new Error('The character files are still downloading.');
    if (this.current.state !== 'ready') throw new Error('Set up Style from an image first.');
    const controller = new AbortController();
    this.characterController = controller;
    const signal = controller.signal;
    this.characterChecked = undefined;
    this.setCharacter({ state: 'downloading', progress: 0, message: 'Downloading…' });
    this.characterPending = (async () => {
      const total = CHARACTER_RELEASE.models.reduce((sum, model) => sum + model.bytes, 0);
      let done = 0;
      await directory(this.paths, this.files.weights);
      for (const model of CHARACTER_RELEASE.models) {
        signal.throwIfAborted();
        const target = this.characterFile(model);
        guard(this.paths, target);
        const present = fs.existsSync(target) && (await assistantHash(target, signal)) === model.sha256;
        if (!present) {
          const staged = await downloadAssistantAsset(model, this.files.weights, signal, (bytes, _total, verifying) =>
            this.setCharacter({
              state: 'downloading',
              progress: ((done + bytes) / total) * 100,
              message: verifying ? 'Checking the download…' : 'Downloading…',
            }),
          );
          signal.throwIfAborted();
          await directory(this.paths, path.dirname(target));
          // A damaged leftover is set aside, never deleted.
          if (fs.existsSync(target)) await fs.promises.rename(target, `${target}.${randomUUID()}.old`);
          try {
            await fs.promises.rename(staged, target);
          } catch (error) {
            // The models folder can sit on another drive: copy across, then drop the downloaded copy.
            if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
            await fs.promises.copyFile(staged, target, fs.constants.COPYFILE_EXCL);
            await fs.promises.unlink(staged);
          }
        }
        done += model.bytes;
      }
      this.characterChecked = this.characterFingerprint();
      this.setCharacter({ state: 'ready', progress: 100, message: READY });
    })()
      .catch(error => {
        this.setCharacter({
          state: 'error',
          message: signal.aborted
            ? 'Download canceled. What’s already downloaded is kept.'
            : error instanceof Error
              ? error.message
              : String(error),
        });
        throw error;
      })
      .finally(() => {
        this.characterPending = undefined;
        this.characterController = undefined;
      });
    return this.characterPending;
  }
  /** The Character files for a picture: fully checked once, then only when a file changes. */
  async verifyCharacter(): Promise<CharacterFiles> {
    if (this.disposed) throw new Error('Latent is closing.');
    const files: CharacterFiles = {
      adapter: { filename: CHARACTER_RELEASE.models[0].filename, sha256: CHARACTER_RELEASE.models[0].sha256 },
      encoder: { filename: CHARACTER_RELEASE.models[1].filename, sha256: CHARACTER_RELEASE.models[1].sha256 },
    };
    const before = this.characterFingerprint();
    if (before && before === this.characterChecked) return files;
    try {
      if (!this.characterPresent()) throw new Error('Get the character files first (Style from an image > Character).');
      for (const model of CHARACTER_RELEASE.models)
        if ((await assistantHash(this.characterFile(model))) !== model.sha256)
          throw new Error(`A character file is damaged (${model.filename}). Download it again.`);
    } catch (error) {
      this.characterChecked = undefined;
      if (this.current.character.state !== 'downloading')
        this.setCharacter({ state: 'error', message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    this.characterChecked = this.characterFingerprint();
    if (this.current.character.state !== 'ready') this.setCharacter({ state: 'ready', message: READY });
    return files;
  }
  cancelCharacter() {
    this.characterController?.abort();
  }
  status(): IPAdapterStatus {
    return structuredClone(this.current);
  }
  private update(value: Partial<IPAdapterStatus>) {
    this.current = { ...this.current, ...value };
    this.changed();
  }
  private receipt(filename: string, location?: 'staged' | 'active') {
    try {
      guard(this.paths, filename);
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024) return undefined;
      const receipt = ipAdapterBundleSchema.parse(JSON.parse(fs.readFileSync(filename, 'utf8')));
      if (location) {
        const present = (filename: string, bytes: number, links = 1) => {
          try {
            guard(this.paths, filename);
            const stat = fs.lstatSync(filename);
            return stat.isFile() && !stat.isSymbolicLink() && stat.nlink <= links && stat.size === bytes;
          } catch {
            return false;
          }
        };
        for (const file of receipt.code.files)
          if (
            !present(
              path.join(location === 'active' ? this.files.liveCode : this.files.code, file.filename),
              file.bytes,
            )
          )
            return undefined;
        for (const file of receipt.provenance.supportFiles)
          if (!present(path.join(this.files.licenses, file.filename), file.bytes)) return undefined;
        for (const model of receipt.models) {
          const live = path.join(this.paths.models, model.directory, model.filename);
          const staged = path.join(this.files.weights, model.filename);
          if (
            location === 'active'
              ? !present(live, model.bytes)
              : !present(staged, model.bytes, 2) && !present(live, model.bytes, 2)
          )
            return undefined;
        }
      }
      return receipt;
    } catch {
      return undefined;
    }
  }
  private async marker(filename: string, bundle: ReviewedIPAdapterBundle) {
    guard(this.paths, filename);
    if (fs.existsSync(filename) && !this.receipt(filename))
      throw new Error('The style tools’ setup record is damaged. Use Repair.');
    await directory(this.paths, path.dirname(filename));
    const pending = `${filename}.${randomUUID()}.pending`;
    await fs.promises.writeFile(pending, JSON.stringify(bundle, null, 2), { flag: 'wx' });
    try {
      guard(this.paths, filename);
      await fs.promises.rename(pending, filename);
    } finally {
      await fs.promises.unlink(pending).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    }
  }
  private async checkCode(directoryName: string, signal?: AbortSignal, live = false) {
    guard(this.paths, directoryName);
    for (const asset of IPADAPTER_RELEASE.codeFiles)
      await verifyFile(this.paths, path.join(directoryName, asset.filename), asset, signal);
    if (live) {
      const allowed = new Set([...IPADAPTER_RELEASE.codeFiles.map(file => file.filename), '__pycache__']);
      for (const name of await fs.promises.readdir(directoryName)) {
        if (!allowed.has(name)) throw new Error('There’s an unexpected file in the style tools folder. Use Repair.');
        guard(this.paths, path.join(directoryName, name));
      }
    }
  }
  private async inspect(location: 'staged' | 'active', signal?: AbortSignal): Promise<ReviewedIPAdapterBundle> {
    const dependencies = await probeIPAdapterDependencies(this.paths, signal);
    await this.checkBaseline();
    await this.checkCode(location === 'active' ? this.files.liveCode : this.files.code, signal, location === 'active');
    for (const file of IPADAPTER_RELEASE.supportFiles)
      await verifyFile(this.paths, path.join(this.files.licenses, file.filename), file, signal);
    const models: ReviewedIPAdapterBundle['models'][number][] = [];
    for (const asset of IPADAPTER_RELEASE.models) {
      const filename =
        location === 'active'
          ? path.join(this.paths.models, asset.directory, asset.filename)
          : path.join(this.files.weights, asset.filename);
      await verifyFile(this.paths, filename, asset, signal);
      models.push({ ...asset, validation: await inspectIPAdapterFile(filename, asset.role) });
    }
    return ipAdapterBundleSchema.parse({
      id: IPADAPTER_RELEASE.id,
      family: 'sdxl',
      validationScope: 'file-integrity-only',
      models: [models[0], models[1]],
      code: {
        repository: IPADAPTER_RELEASE.codeRepository,
        revision: IPADAPTER_RELEASE.codeRevision,
        directory: IPADAPTER_RELEASE.customNodeDirectory,
        license: IPADAPTER_RELEASE.codeLicense,
        files: IPADAPTER_RELEASE.codeFiles,
      },
      provenance: {
        repository: IPADAPTER_RELEASE.modelRepository,
        revision: IPADAPTER_RELEASE.modelRevision,
        modelLicense: IPADAPTER_RELEASE.modelLicense,
        encoderOriginLicense: IPADAPTER_RELEASE.encoderOriginLicense,
        encoderOriginRevision: IPADAPTER_RELEASE.encoderOriginRevision,
        supportFiles: IPADAPTER_RELEASE.supportFiles,
      },
      dependencies,
      verifiedAt: new Date().toISOString(),
    });
  }
  private async checkBaseline() {
    const filename = path.join(this.paths.runtime, 'installed.json');
    guard(this.paths, filename);
    const stat = await fs.promises.lstat(filename);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) throw new Error('Set up the engine first.');
    // Works on every engine Latent ships; the engine itself is asked for the style tools before each picture.
    const baseline = JSON.parse(await fs.promises.readFile(filename, 'utf8'));
    if (typeof baseline?.comfyVersion !== 'string') throw new Error('Set up the engine first.');
  }
  private async prepareRepair(signal: AbortSignal) {
    const stopped = () => {
      signal.throwIfAborted();
      if (!this.isEngineStopped()) throw new Error('The engine has to be stopped to repair the style tools.');
    };
    stopped();
    const changed: string[] = [];
    const inspect = async (filename: string, asset?: AssistantAsset) => {
      guard(this.paths, filename);
      if (!fs.existsSync(filename)) return;
      const stat = await fs.promises.lstat(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
        throw new Error('Repair can’t replace linked files. Nothing was changed.');
      if (!asset || stat.size !== asset.bytes || (await assistantHash(filename, signal)) !== asset.sha256)
        changed.push(filename);
    };
    // Validate the entire plan before moving anything. Unknown custom code is
    // not part of the repair plan and remains untouched.
    for (const asset of IPADAPTER_RELEASE.models) {
      await inspect(path.join(this.paths.models, asset.directory, asset.filename), asset);
      await inspect(path.join(this.files.weights, asset.filename), asset);
    }
    for (const asset of IPADAPTER_RELEASE.codeFiles) {
      await inspect(path.join(this.files.liveCode, asset.filename), asset);
      await inspect(path.join(this.files.code, asset.filename), asset);
    }
    for (const asset of IPADAPTER_RELEASE.supportFiles)
      await inspect(path.join(this.files.licenses, asset.filename), asset);
    await inspect(this.files.marker);
    await inspect(this.files.stageMarker);
    const retained = path.join(this.files.cache, `repair-${randomUUID()}`);
    await directory(this.paths, retained);
    const moves = changed.map((filename, index) => ({
      from: filename,
      to: path.join(retained, `${index}-${path.basename(filename)}`),
    }));
    await fs.promises.writeFile(path.join(retained, 'preserved-files.json'), JSON.stringify(moves, null, 2), {
      flag: 'wx',
    });
    for (const move of moves) {
      stopped();
      guard(this.paths, move.from);
      guard(this.paths, move.to);
      await fs.promises.rename(move.from, move.to);
    }
    this.update({ bundle: undefined, message: 'Setting broken files aside…' });
  }
  stage(repair = false): Promise<ReviewedIPAdapterBundle> {
    return this.operation('staging', async signal => {
      if (repair) await this.prepareRepair(signal);
      if (this.receipt(this.files.marker)) return this.verify();
      const total = [
        ...IPADAPTER_RELEASE.models,
        ...IPADAPTER_RELEASE.codeFiles,
        ...IPADAPTER_RELEASE.supportFiles,
      ].reduce((sum, asset) => sum + asset.bytes, 0);
      let completed = 0;
      for (const [folder, assets] of [
        [this.files.code, IPADAPTER_RELEASE.codeFiles],
        [this.files.licenses, IPADAPTER_RELEASE.supportFiles],
        [this.files.weights, IPADAPTER_RELEASE.models],
      ] as const) {
        await directory(this.paths, folder);
        for (const asset of assets) {
          signal.throwIfAborted();
          const staged = path.join(folder, asset.filename);
          if (repair && folder === this.files.weights && !fs.existsSync(staged)) {
            const model = IPADAPTER_RELEASE.models.find(model => model.filename === asset.filename)!;
            const live = path.join(this.paths.models, model.directory, asset.filename);
            if (fs.existsSync(live)) {
              await verifyFile(this.paths, live, asset, signal);
              const free = await fs.promises.statfs(folder);
              if (free.bavail * free.bsize < asset.bytes + 256 * 1024 * 1024)
                throw new Error('Not enough free disk space to repair the style tools. Nothing was changed.');
              signal.throwIfAborted();
              await fs.promises.copyFile(live, staged, fs.constants.COPYFILE_EXCL);
            }
          }
          await downloadAssistantAsset(asset, folder, signal, (bytes, _total, verifying) =>
            this.update({
              progress: ((completed + bytes) / total) * 100,
              message: verifying ? 'Checking the download…' : 'Downloading…',
            }),
          );
          completed += asset.bytes;
        }
      }
      const bundle = await this.inspect('staged', signal);
      await this.marker(this.files.stageMarker, bundle);
      this.update({
        state: 'staged',
        progress: 100,
        bundle,
        message: 'Downloaded. Finishing setup…',
      });
      return bundle;
    });
  }
  activate(): Promise<ReviewedIPAdapterBundle> {
    return this.operation('activating', async signal => {
      const stopped = () => {
        signal.throwIfAborted();
        if (!this.isEngineStopped())
          throw new Error('The engine has to be stopped to finish setting up the style tools.');
      };
      stopped();
      if (this.receipt(this.files.marker)) {
        const bundle = await this.inspect('active', signal);
        this.update({ state: 'ready', bundle, message: READY });
        return bundle;
      }
      // No fetch or package installation occurs in the activation phase.
      await this.checkCode(this.files.code, signal);
      await this.checkBaseline();
      await probeIPAdapterDependencies(this.paths, signal);
      for (const asset of IPADAPTER_RELEASE.supportFiles)
        await verifyFile(this.paths, path.join(this.files.licenses, asset.filename), asset, signal);
      for (const asset of IPADAPTER_RELEASE.models) {
        stopped();
        await publishIPAdapterModel(
          this.paths,
          path.join(this.files.weights, asset.filename),
          path.join(this.paths.models, asset.directory, asset.filename),
          asset,
          this.isEngineStopped,
          signal,
        );
      }
      if (fs.existsSync(this.files.liveCode)) {
        for (const asset of IPADAPTER_RELEASE.codeFiles) {
          const live = path.join(this.files.liveCode, asset.filename);
          if (!fs.existsSync(live)) {
            await verifyFile(this.paths, path.join(this.files.code, asset.filename), asset, signal);
            stopped();
            guard(this.paths, live);
            await fs.promises.copyFile(path.join(this.files.code, asset.filename), live, fs.constants.COPYFILE_EXCL);
          }
        }
        await this.checkCode(this.files.liveCode, signal, true);
      } else {
        const pending = path.join(this.files.cache, `activation-${randomUUID()}`);
        await directory(this.paths, pending);
        for (const asset of IPADAPTER_RELEASE.codeFiles) {
          await verifyFile(this.paths, path.join(this.files.code, asset.filename), asset, signal);
          await fs.promises.copyFile(
            path.join(this.files.code, asset.filename),
            path.join(pending, asset.filename),
            fs.constants.COPYFILE_EXCL,
          );
        }
        await this.checkCode(pending, signal);
        await directory(this.paths, path.dirname(this.files.liveCode));
        stopped();
        guard(this.paths, this.files.liveCode);
        if (fs.existsSync(this.files.liveCode))
          throw new Error('There’s already a style tools folder in the way. Use Repair.');
        await fs.promises.rename(pending, this.files.liveCode);
      }
      stopped();
      const bundle = await this.inspect('active', signal);
      await this.marker(this.files.marker, bundle);
      this.update({
        state: 'ready',
        progress: 100,
        bundle,
        message: READY,
      });
      return bundle;
    });
  }
  private operation(
    state: 'staging' | 'activating',
    task: (signal: AbortSignal) => Promise<ReviewedIPAdapterBundle>,
  ): Promise<ReviewedIPAdapterBundle> {
    if (this.disposed) return Promise.reject(new Error('Latent is closing.'));
    if (this.pending) return Promise.reject(new Error('The style tools are still setting up.'));
    if (state === 'activating' && !this.isEngineStopped())
      return Promise.reject(new Error('The engine has to be stopped to finish setting up the style tools.'));
    const controller = new AbortController();
    this.controller = controller;
    this.update({
      state,
      progress: 0,
      message: state === 'staging' ? 'Downloading…' : 'Finishing setup…',
    });
    this.pending = withReviewedAssetLock(this.paths, 'ipadapter-plus-sdxl-vit-h', controller.signal, task)
      .catch(error => {
        this.update({
          state: 'error',
          message: controller.signal.aborted
            ? 'Setup canceled. What’s already downloaded is kept.'
            : error instanceof Error
              ? error.message
              : String(error),
        });
        throw error;
      })
      .finally(() => {
        this.pending = undefined;
        this.controller = undefined;
      });
    return this.pending;
  }
  /** Size, time and identity of every installed file: cheap to read, and any swap or edit changes it. */
  private fingerprint() {
    const files = [
      this.files.marker,
      this.paths.python,
      path.join(this.paths.runtime, 'installed.json'),
      ...IPADAPTER_RELEASE.codeFiles.map(file => path.join(this.files.liveCode, file.filename)),
      ...IPADAPTER_RELEASE.supportFiles.map(file => path.join(this.files.licenses, file.filename)),
      ...IPADAPTER_RELEASE.models.map(model => path.join(this.paths.models, model.directory, model.filename)),
    ];
    try {
      return files
        .map(filename => {
          const stat = fs.statSync(filename, { bigint: true });
          return `${filename}|${stat.size}|${stat.mtimeNs}|${stat.ino}`;
        })
        .join('\n');
    } catch {
      return undefined;
    }
  }
  /** Full check of the 3.4 GB of files the first time; after that only when a file has changed. */
  async verify(): Promise<ReviewedIPAdapterBundle> {
    if (this.disposed) throw new Error('Latent is closing.');
    const before = this.fingerprint();
    if (before && this.verified?.key === before && this.current.state === 'ready')
      return structuredClone(this.verified.bundle);
    try {
      const bundle = await this.inspect('active');
      const after = this.fingerprint();
      this.verified = after && after === before ? { key: after, bundle: structuredClone(bundle) } : undefined;
      this.update({ state: 'ready', bundle, message: READY });
      return bundle;
    } catch (error) {
      this.verified = undefined;
      this.update({
        state: 'error',
        bundle: undefined,
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
  cancel() {
    this.controller?.abort();
  }
  async dispose() {
    this.disposed = true;
    this.cancel();
    this.cancelCharacter();
    await this.pending?.catch(() => undefined);
    await this.characterPending?.catch(() => undefined);
  }
}
