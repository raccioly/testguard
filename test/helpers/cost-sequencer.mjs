// vitest sequencer: `--shard=i/n` takes the i-th of the cost-packed shards (test/helpers/shard-plan.mjs)
// instead of vitest's path-hash slice. Everything else is vitest's own.
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseSequencer } from 'vitest/node';
import { orderByCost, packShards } from './shard-plan.mjs';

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

  // Longest first (orderByCost), in every run, sharded or not: a local `npm test` is one process on the same workers, so the
  // same order keeps its heavy files from starting last. Measured on one machine, 376 files: 343 s in vitest's own order (largest source first), 359 s and 340 s in this one, so a local run is no slower. Specs of one file (several projects) keep their relative order.
  async sort(files) {
    const { config } = this.ctx;
    const map = JSON.parse(readFileSync(MAP, 'utf8'));
    const relativeOf = (spec) => relative(resolve(config.root), resolve(config.root, spec.moduleId)).split('\\').join('/');
    const rank = new Map(orderByCost(files.map(relativeOf), map).map((file, i) => [file, i]));
    return [...files].sort((a, b) => rank.get(relativeOf(a)) - rank.get(relativeOf(b)));
  }
}
