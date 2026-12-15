// Word-level diff between a raw Parakeet transcript chunk and its
// glossary-corrected form (BT-5 Phase C). Pure functions, no DOM:
// diffWords returns an ordered list of parts
// { type: 'same' | 'del' | 'ins', text } where 'del' text appears
// only in the raw form and 'ins' text only in the corrected form.
// Used by the inline diff popovers in the transcript box and by
// the Node tests.

export function diffWords(raw, corrected) {
  const a = String(raw || '').split(/\s+/).filter(Boolean);
  const b = String(corrected || '').split(/\s+/).filter(Boolean);
  // Longest-common-subsequence table over words.
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const parts = [];
  const push = (type, word) => {
    const last = parts[parts.length - 1];
    if (last && last.type === type) last.text += ' ' + word;
    else parts.push({ type, text: word });
  };
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) { push('same', a[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { push('del', a[i]); i++; }
    else { push('ins', b[j]); j++; }
  }
  while (i < m) { push('del', a[i]); i++; }
  while (j < n) { push('ins', b[j]); j++; }
  return parts;
}

export function hasDiff(raw, corrected) {
  return diffWords(raw, corrected).some((p) => p.type !== 'same');
}
