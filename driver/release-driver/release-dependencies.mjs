// Match the dependency lines read by the pinned Archon picker.
const DEPENDENCY = /^(\s*[-*]?\s*\**depends on\**:?\**\s*)(.*)$/i;
const TOKEN = /\[[^\]\n]*\]\(https?:\/\/[^)]+\)|https?:\/\/[^\s<>)]+|(?:[\w.-]+\/[\w.-]+)?#\d+/gi;
const HASH = /(?:([\w.-]+\/[\w.-]+))?#(\d+)/g;
const GITHUB_REPO = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)(?=[/#?)]|$)/i;

export const mergeNote = ref => `Merges after: ${ref} (same release, builds now)`;
// Only a note from a picker-visible declaration can restore a build prerequisite.
const ORIGIN = " <!-- forge:release-dependency -->";
const MOVED_NOTE = /^Merges after: #(\d+) \(same release, builds now\) <!-- forge:release-dependency -->$/;

export function rewriteReleaseDependencies(body, peers, repo, self, outside = new Set()) {
  const lines = body.split(/(\r?\n)/);
  const origins = new Set(lines.filter(line => MOVED_NOTE.test(line)));
  const restored = new Set();
  const moves = new Set();
  const result = [];
  const eol = lines[1] || "\n";

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const note = MOVED_NOTE.exec(line);
    if (note && outside.has(Number(note[1]))) {
      restored.add(Number(note[1]));
      const declaration = `Depends on: #${note[1]}`;
      if (!lines.some(l => l === declaration)) result.push(declaration, lines[i + 1]);
      continue;
    }
    const match = DEPENDENCY.exec(line);
    const moved = new Set();
    const residual = match?.[2].replace(TOKEN, token => {
      const url = /https?:\/\//i.test(token);
      const linkedRepo = GITHUB_REPO.exec(token)?.[1];
      return token.replace(HASH, (ref, qualified, number) => {
        const n = Number(number);
        const source = linkedRepo || qualified;
        if ((url && !linkedRepo) || (source && source.toLowerCase() !== repo.toLowerCase()) || n === self || !peers.has(n)) return ref;
        moved.add(n);
        return url ? ref.replace("#", "&num;") : "";
      });
    });
    if (!moved.size) {
      result.push(line, lines[i + 1]);
      continue;
    }
    const context = residual.replace(/^[\s,;]+|[\s,;]+$/g, "").replace(/[,;]\s*([,;])/g, "$1")
      .replace(/^and(?:\s+(?=#)|$)|(?<=#\d)\s+and$/gi, "");
    const replacement = [];
    if (/#\d+/.test(context)) replacement.push(match[1] + context);
    else if (/[\p{L}\p{N}]/u.test(context)) replacement.push(`Dependency context: ${context}`);
    for (const n of moved) {
      const note = mergeNote(`#${n}`) + ORIGIN;
      if (!origins.has(note)) replacement.push(note);
      origins.add(note);
      moves.add(n);
    }
    if (replacement.length) result.push(replacement.join(lines[i + 1] || eol), lines[i + 1]);
  }
  const updated = result.join("");
  const plainDuplicates = new Set([...moves].map(n => mergeNote(`#${n}`)).filter(note => origins.has(note + ORIGIN)));
  const deduped = plainDuplicates.size ? updated.replace(/[^\r\n]+(?:\r?\n|$)/g, line => plainDuplicates.has(line.trim()) ? "" : line) : updated;
  return { body: deduped, moved: [...moves], restored: [...restored] };
}
