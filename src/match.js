/** Finds names that look like what was asked for. */

export const wordsOf = (name) => name.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean);

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** 0 = unrelated, 1 = the same apart from case and separators */
export function similarity(a, b) {
  const [x, y] = [wordsOf(a).join(''), wordsOf(b).join('')];
  if (!x || !y) return 0;
  if (x === y) return 1;
  const edit = 1 - distance(x, y) / Math.max(x.length, y.length);
  const [p, q] = [new Set(wordsOf(a)), new Set(wordsOf(b))];
  const shared = [...p].filter((w) => q.has(w)).length / Math.max(p.size, q.size);
  const inside = Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x)) ? 0.6 : 0;
  return Math.max(edit, shared * 0.9, inside);
}

export function nearest(name, candidates, limit = 4) {
  return [...new Set(candidates)].filter((c) => c !== name && c.length < 80 && (!c.startsWith('_') || name.startsWith('_')))
    .map((c) => [c, similarity(name, c)]).filter(([, s]) => s >= 0.5)
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length).slice(0, limit).map(([c]) => c);
}

/** Ranks { name, doc, signature } entries for search words. Every word must occur somewhere. */
export function rank(entries, query) {
  const wanted = wordsOf(query);
  if (!wanted.length) return [];
  const scored = [];
  for (const entry of entries) {
    const name = wordsOf(entry.name);
    const joined = name.join('');
    const doc = (entry.doc ?? '').toLowerCase();
    const signature = (entry.signature ?? '').toLowerCase();
    let score = 0;
    for (const w of wanted) {
      const points = name.includes(w) ? 10 : joined.includes(w) ? 6 : new RegExp(`(?<![\\p{L}\\d])${w}`, 'u').test(doc) ? 3 : signature.includes(w) ? 1 : 0;
      if (!points) { score = 0; break; }
      score += points;
    }
    if (score) scored.push([entry, score - name.length * 0.1 - (entry.member ? 0.5 : 0) - (entry.deprecated ? 2 : 0)]);
  }
  return scored.sort((a, b) => b[1] - a[1]).map(([entry]) => entry);
}
