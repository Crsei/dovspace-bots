type Member = { id: string; name: string };
const endOfName = /[\s,.!?;:()，。！？；：、（）]/u;

/** Match a whole display name, not an internal identifier. Duplicate names require an explicit picker selection. */
export function messageTargets(text: string, selected: string[], members: Member[]) {
  const refs = new Set(selected);
  let unresolved = selected.some(id => !members.some(b => b.id === id));
  const starts = /(?:^|\s)@/gu;
  for (let match = starts.exec(text); match; match = starts.exec(text)) {
    const offset = starts.lastIndex;
    let longest = 0;
    let candidates: string[] = [];
    for (const b of members) {
      const len = b.name.length;
      if (len < longest || text.slice(offset, offset + len).toLowerCase() !== b.name.toLowerCase()) continue;
      const next = text[offset + len];
      if (next && !endOfName.test(next)) continue;
      if (len > longest) { longest = len; candidates = []; }
      candidates.push(b.id);
    }
    if (candidates.length === 1) refs.add(candidates[0]!);
    else if (!candidates.some(id => selected.includes(id))) unresolved = true;
    starts.lastIndex += longest;
  }
  return { refs: [...refs], unresolved: unresolved || refs.size > 12 };
}
