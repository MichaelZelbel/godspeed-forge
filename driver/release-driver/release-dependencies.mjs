// Match the dependency lines read by the pinned Archon picker.
const DEPENDENCY = /^(\s*[-*]?\s*\**depends on\**:?\**\s*)(.*)$/i;
const REFERENCE = /\[[^\]\n]*\]\(https?:\/\/[^)]+\)|https?:\/\/[^\s<>)]+|(?:(?<repo>[\w.-]+\/[\w.-]+))?#(?<number>\d+)/gi;

const LINKED_ISSUE = /^\[#(?<number>\d+)\]\(https?:\/\/github\.com\/(?<repo>[\w.-]+\/[\w.-]+)\/issues\/\k<number>\)$/i;

export const mergeNote = ref => `Merges after: ${ref} (same release, builds now)`;

export function rewriteReleaseDependencies(body, peers, repo, self) {
  const lines = body.split(/(\r?\n)/);
  const existing = new Set(lines.map(line => line.trim()));
  const moves = new Set();
  const result = [];
  const eol = lines[1] || "\n";

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const match = DEPENDENCY.exec(line);
    const moved = new Set();
    const residual = match?.[2].replace(REFERENCE, (ref, ...args) => {
      const { repo: qualified, number } = LINKED_ISSUE.exec(ref)?.groups || args.at(-1);
      const n = Number(number);
      if (!number || (qualified && qualified.toLowerCase() !== repo.toLowerCase()) || n === self || !peers.has(n)) return ref;
      moved.add(n);
      return "";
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
      const note = mergeNote(`#${n}`);
      if (!existing.has(note)) {
        replacement.push(note);
        existing.add(note);
      }
      moves.add(n);
    }
    if (replacement.length) result.push(replacement.join(lines[i + 1] || eol), lines[i + 1]);
  }
  return { body: result.join(""), moved: [...moves] };
}
