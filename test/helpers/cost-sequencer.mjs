// vitest sequencer: `--shard=i/n` takes the i-th of the cost-packed shards (test/helpers/shard-plan.mjs)
// instead of vitest's path-hash slice. Everything else is vitest's own.
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseSequencer } from 'vitest/node';
import { packShards } from './shard-plan.mjs';

const MAP = join(dirname(fileURLToPath(import.meta.url)), '..', 'shard-costs.json');

export default class CostSequencer extends BaseSequencer {
  async shard(files) {
    const { config } = this.ctx;
    const { index, count } = config.shard;
    const map = JSON.parse(readFileSync(MAP, 'utf8'));
    const relativeOf = (spec) => relative(resolve(config.root), resolve(config.root, spec.moduleId)).split('\\').join('/');
    const byPath = new Map();
    for (const spec of files) {
      const key = relativeOf(spec);
      byPath.set(key, [...(byPath.get(key) ?? []), spec]);
    }
    const mine = new Set(packShards([...byPath.keys()], map, count)[index - 1].files);
    return files.filter((spec) => mine.has(relativeOf(spec)));
  }
}
