// Match the dependency lines read by the pinned Archon picker.
const DEPENDENCY = /^(\s*[-*]?\s*\**depends on\**:?\**\s*)(.*)$/i;
const TOKEN = /\[([^\]\n]*)\]\(\s*(?:<([^>\n]*)>|([^\s()]+(?:\([^()\n]*\)[^\s()]*)*))\s*(?:(?:"[^"\n]*"|'[^'\n]*')\s*)?\)|(https?:\/\/[^\s<>)]+)|(?:[\w.-]+\/[\w.-]+)?#\d+/gi;
const HASH = /(?:([\w.-]+\/[\w.-]+))?#(\d+)/g;

function linkRepository(destination) {
  const url = URL.parse(destination);
  return url?.hostname === "github.com" && ["http:", "https:"].includes(url.protocol)
    ? /^\/([\w.-]+\/[\w.-]+)(?:\/|$)/.exec(url.pathname)?.[1]?.toLowerCase()
    : undefined;
}

export const mergeNote = ref => `Merges after: ${ref} (same release, builds now)`;
// Only a note from a picker-visible declaration can restore a build prerequisite.
const ORIGIN = "<!-- forge:release-dependency";
const originMarker = n => `${ORIGIN}:#${n} -->`;
const MARKED_ISSUE = new RegExp(`${originMarker("(\\d+)")}$`);
const LEGACY_ORIGIN = `${ORIGIN} -->`;

function movedIssue(line) {
  const number = MARKED_ISSUE.exec(line)?.[1]
    ?? (line.endsWith(LEGACY_ORIGIN) ? /#(\d+)/.exec(line.slice(0, -LEGACY_ORIGIN.length))?.[1] : undefined);
  return number === undefined ? undefined : Number(number);
}

export function rewriteReleaseDependencies(body, peers, repo, self, members) {
  const lines = body.split(/(\r?\n)/);
  const origins = new Set(lines.map(movedIssue).filter(n => n !== undefined));
  const local = repo.toLowerCase();
  const restored = new Set();
  const moves = new Set();
  const result = [];
  const eol = lines[1] || "\n";

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const note = movedIssue(line);
    if (note !== undefined && note !== self && members && !members.has(note)) {
      const declaration = `Depends on: #${note}`;
      if (!restored.has(note) && !lines.includes(declaration)) result.push(declaration, lines[i + 1]);
      restored.add(note);
      continue;
    }
    const match = DEPENDENCY.exec(line);
    const moved = new Set();
    const residual = match?.[2].replace(TOKEN, (token, label, angled, target, bareUrl) => {
      const destination = angled ?? target ?? bareUrl;
      const linked = destination !== undefined;
      if (linked && linkRepository(destination) !== local) return token;
      const move = (ref, qualified, number) => {
        const n = Number(number);
        if ((qualified && qualified.toLowerCase() !== local) || n === self || !peers.has(n)) return ref;
        moved.add(n);
        return linked ? ref.replace("#", "&num;") : "";
      };
      if (!linked) return token.replace(HASH, move);
      const link = text => text.replace(/#(\d+)/g, (ref, number) => move(ref, undefined, number));
      return label === undefined ? link(token) : `[${label.replace(HASH, move)}${link(token.slice(label.length + 1))}`;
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
      if (!origins.has(n)) replacement.push(`${mergeNote(`#${n}`)} ${originMarker(n)}`);
      origins.add(n);
      moves.add(n);
    }
    if (replacement.length) result.push(replacement.join(lines[i + 1] || eol), lines[i + 1]);
  }
  const updated = result.join("");
  const plainDuplicates = new Set([...moves].map(n => mergeNote(`#${n}`)));
  const deduped = plainDuplicates.size ? updated.replace(/[^\r\n]+(?:\r?\n|$)/g, line => plainDuplicates.has(line.trim()) ? "" : line) : updated;
  return { body: deduped, moved: [...moves], restored: [...restored] };
}
