'use strict';
/** Diff unificado sencillo (LCS por líneas) para previsualizar cambios antes de pedir permiso. */

function splitLines(s) {
  if (s === '') return [];
  const lines = s.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function lcsOps(a, b) {
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const t = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push([' ', a[i]]); i++; j++; }
    else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) ops.push(['-', a[i++]]);
    else ops.push(['+', b[j++]]);
  }
  while (i < n) ops.push(['-', a[i++]]);
  while (j < m) ops.push(['+', b[j++]]);
  return ops;
}

/**
 * @returns {{text:string, added:number, removed:number, truncated:boolean}}
 */
function unifiedDiff(oldText, newText, { name = 'archivo', context = 3, maxLines = 400 } = {}) {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  if (!midA.length && !midB.length) return { text: '(sin cambios)', added: 0, removed: 0, truncated: false };

  let midOps;
  if (midA.length * midB.length > 4_000_000) {
    midOps = [...midA.map((l) => ['-', l]), ...midB.map((l) => ['+', l])];
  } else {
    midOps = lcsOps(midA, midB);
  }
  const ops = [
    ...a.slice(0, pre).map((l) => [' ', l]),
    ...midOps,
    ...a.slice(a.length - suf).map((l) => [' ', l]),
  ];
  const added = midOps.filter((o) => o[0] === '+').length;
  const removed = midOps.filter((o) => o[0] === '-').length;

  // hunks con contexto
  const keep = new Array(ops.length).fill(false);
  ops.forEach((o, i) => {
    if (o[0] !== ' ') for (let k = Math.max(0, i - context); k <= Math.min(ops.length - 1, i + context); k++) keep[k] = true;
  });
  const out = [`--- ${name} (actual)`, `+++ ${name} (propuesto)`];
  let ai = 0;
  let bi = 0;
  let i = 0;
  let truncated = false;
  while (i < ops.length) {
    if (!keep[i]) { if (ops[i][0] !== '+') ai++; if (ops[i][0] !== '-') bi++; i++; continue; }
    const startA = ai + 1;
    const startB = bi + 1;
    const hunk = [];
    let cntA = 0;
    let cntB = 0;
    while (i < ops.length && keep[i]) {
      const [k, l] = ops[i];
      hunk.push(`${k}${l}`);
      if (k !== '+') { ai++; cntA++; }
      if (k !== '-') { bi++; cntB++; }
      i++;
    }
    out.push(`@@ -${startA},${cntA} +${startB},${cntB} @@`, ...hunk);
    if (out.length > maxLines) { truncated = true; break; }
  }
  if (truncated) out.length = maxLines;
  if (truncated) out.push('… (diff recortado)');
  return { text: out.join('\n'), added, removed, truncated };
}

module.exports = { unifiedDiff };
