import { createHash } from 'node:crypto';

const LONGEST_CYCLE = 3;

/**
 * Notices a run going round in circles: the same calls giving the same results, one after another or in a cycle of
 * up to three. Repeats with something new in between do not count, so a long job may run its tests a hundred times.
 */
export class Repeats {
  #seen: string[] = [];

  /** Records one step and returns how many times in a row the latest cycle has now happened. */
  add(step: unknown): number {
    this.#seen.push(createHash('sha256').update(JSON.stringify(step)).digest('base64'));
    if (this.#seen.length > 100) this.#seen.shift();
    return this.count();
  }

  count(): number {
    let most = 0;
    for (let length = 1; length <= LONGEST_CYCLE; length++) {
      const cycle = this.#seen.slice(-length).join();
      let times = 0;
      for (let end = this.#seen.length; end >= length && this.#seen.slice(end - length, end).join() === cycle; end -= length) times++;
      most = Math.max(most, times);
    }
    return most;
  }

  reset(): void {
    this.#seen = [];
  }
}
