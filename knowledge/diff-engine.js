/**
 * knowledge/diff-engine.js
 *
 * Myers line-level diff for AX accessibility tree text.
 *
 * Produces a unified diff string (similar to `git diff`) between two tree
 * snapshots. The diff is stored in ax_diffs.diff_text and can be served
 * directly to an LLM: "these nodes appeared, these disappeared."
 *
 * Pure JS implementation — no external dependencies.
 */

/**
 * Compute the Myers shortest edit script between two arrays of lines.
 * Returns an array of edit operations: { type: 'eq'|'ins'|'del', line: string }
 *
 * @param {string[]} aLines
 * @param {string[]} bLines
 * @returns {Array<{ type: 'eq'|'ins'|'del', line: string }>}
 */
function myersDiff(aLines, bLines) {
  const N = aLines.length;
  const M = bLines.length;

  if (N === 0 && M === 0) return [];
  if (N === 0) return bLines.map((l) => ({ type: 'ins', line: l }));
  if (M === 0) return aLines.map((l) => ({ type: 'del', line: l }));

  const MAX = N + M;
  const V = new Array(2 * MAX + 1).fill(0);
  const trace = [];

  outer: for (let d = 0; d <= MAX; d++) {
    trace.push([...V]);
    for (let k = -d; k <= d; k += 2) {
      const ki = k + MAX;
      let x;
      if (k === -d || (k !== d && V[ki - 1] < V[ki + 1])) {
        x = V[ki + 1];
      } else {
        x = V[ki - 1] + 1;
      }
      let y = x - k;
      while (x < N && y < M && aLines[x] === bLines[y]) {
        x++;
        y++;
      }
      V[ki] = x;
      if (x >= N && y >= M) break outer;
    }
  }

  // Backtrack to find the path
  const ops = [];
  let x = N;
  let y = M;

  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const Vd = trace[d];
    const k = x - y;
    const ki = k + MAX;
    let prevK;
    if (k === -d || (k !== d && Vd[ki - 1] < Vd[ki + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = Vd[prevK + MAX];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      ops.unshift({ type: 'eq', line: aLines[x - 1] });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) {
        ops.unshift({ type: 'ins', line: bLines[y - 1] });
        y--;
      } else {
        ops.unshift({ type: 'del', line: aLines[x - 1] });
        x--;
      }
    }
  }

  return ops;
}

/**
 * Produce a unified diff string from two AX tree text values.
 * Returns null if both texts are identical.
 *
 * @param {string|null} beforeText
 * @param {string|null} afterText
 * @param {{ context?: number }} [opts]
 * @returns {{ diffText: string|null, added: number, removed: number, changed: number }}
 */
export function diffAxTrees(beforeText, afterText, opts = {}) {
  const CONTEXT = opts.context ?? 3;
  const before = (beforeText ?? '').split('\n');
  const after  = (afterText  ?? '').split('\n');

  if (beforeText === afterText) {
    return { diffText: null, added: 0, removed: 0, changed: 0 };
  }

  const ops = myersDiff(before, after);
  if (ops.length === 0) {
    return { diffText: null, added: 0, removed: 0, changed: 0 };
  }

  let added = 0;
  let removed = 0;

  // Build unified diff hunks
  const lines = [];
  lines.push('--- before');
  lines.push('+++ after');

  let i = 0;
  while (i < ops.length) {
    // Find next change
    if (ops[i].type === 'eq') { i++; continue; }

    // Collect context before
    const hunkStart = Math.max(0, i - CONTEXT);
    const hunkLines = [];

    // Back-fill context eq lines
    for (let c = hunkStart; c < i; c++) {
      if (ops[c].type === 'eq') hunkLines.push(` ${ops[c].line}`);
    }

    // Collect change block
    let j = i;
    while (j < ops.length && ops[j].type !== 'eq') {
      if (ops[j].type === 'ins') { hunkLines.push(`+${ops[j].line}`); added++; }
      if (ops[j].type === 'del') { hunkLines.push(`-${ops[j].line}`); removed++; }
      j++;
    }

    // Forward context eq lines
    let ctx = 0;
    while (j < ops.length && ctx < CONTEXT) {
      if (ops[j].type === 'eq') { hunkLines.push(` ${ops[j].line}`); ctx++; }
      j++;
    }

    if (hunkLines.length > 0) {
      lines.push('@@ change @@');
      lines.push(...hunkLines);
    }

    i = j;
  }

  const diffText = lines.join('\n');
  return {
    diffText: diffText.length > 3 ? diffText : null,
    added,
    removed,
    changed: Math.min(added, removed), // conservative estimate of modified lines
  };
}
