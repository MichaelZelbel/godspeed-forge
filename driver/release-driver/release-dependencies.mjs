// Match the dependency lines read by the pinned Archon picker.
const DEPENDENCY = /^(\s*[-*]?\s*\**depends on\**:?\**\s*)(.*)$/i;
const TOKEN = /!?\[|(?:https?:\/\/|\/\/[\w.-]+\/|\/[\w.-]+\/[\w.-]+\/)[^\s<>)]*|(?:[\w.-]+\/[\w.-]+)?#\d+/gi;
const HASH = /(?:([\w.-]+\/[\w.-]+))?#(\d+)/g;

function closingDelimiter(text, start, open, close) {
  let depth = 1;
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === close && --depth === 0) return i;
    else if (text[i] === open) depth++;
  }
  return -1;
}

function inlineDestination(text, opening) {
  const rest = text.slice(opening + 1).trimStart();
  const start = text.length - rest.length;
  let end = start;
  if (rest.startsWith("<")) {
    end = closingDelimiter(text, start, "<", ">") + 1;
    if (!end) return null;
  } else {
    while (end < text.length && !/[\s)]/.test(text[end])) {
      if (text[end] === "(") {
        end = closingDelimiter(text, end, "(", ")");
        if (end < 0) return null;
      } else if (text[end] === "\\") end++;
      end++;
    }
  }
  const suffix = /^\s*(?:(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^)\\])*\))\s*)?\)/.exec(text.slice(end));
  if (!suffix) return null;
  return { end: end + suffix[0].length, start, stop: end, destination: text.slice(start, end).replace(/^<|>$/g, "") };
}

function linkRepository(destination, repo, issue) {
  const url = URL.parse(destination, `https://github.com/${repo}/issues/${issue || ""}`);
  return url?.hostname === "github.com" && ["http:", "https:"].includes(url.protocol)
    ? /^\/([\w.-]+\/[\w.-]+)(?:\/|$)/.exec(url.pathname)?.[1]?.toLowerCase()
    : undefined;
}

function rewriteReferences(text, repo, self, peers, moved, inLabel = false) {
  const tokens = new RegExp(TOKEN);
  const move = (ref, qualified, number, linked) => {
    const n = Number(number);
    if ((qualified && qualified.toLowerCase() !== repo) || n === self || !peers.has(n)) return ref;
    moved.add(n);
    return linked ? ref.replace("#", "&num;") : "";
  };
  const rewrite = (span, linked) => span.replace(HASH, (ref, qualifier, number) => move(ref, qualifier, number, linked));
  let output = "", cursor = 0;
  for (let match; (match = tokens.exec(text));) {
    const token = match[0];
    let end = tokens.lastIndex, link, labelEnd;
    const bracketed = token.endsWith("[");
    if (bracketed) {
      labelEnd = closingDelimiter(text, end - 1, "[", "]");
      if (labelEnd < 0) continue;
      end = labelEnd + 1;
      if (text[end] === "(") {
        link = inlineDestination(text, end);
        if (link) end = link.end;
      } else if (text[end] === "[") {
        const reference = closingDelimiter(text, end, "[", "]");
        if (reference >= 0) end = reference + 1;
      }
    } else if (!token.match(/^(?:[\w.-]+\/[\w.-]+)?#/)) {
      link = { start: match.index, stop: end, destination: token };
    }
    output += text.slice(cursor, match.index);
    if (link && linkRepository(link.destination, repo, self) === repo) {
      if (bracketed) {
        output += token + rewriteReferences(text.slice(match.index + token.length, labelEnd), repo, self, peers, moved, true);
        output += text.slice(labelEnd, link.start);
      }
      const destination = text.slice(link.start, link.stop);
      const fragment = destination.indexOf("#");
      output += fragment < 0 ? destination : destination.slice(0, fragment) + rewrite(destination.slice(fragment), true);
      output += rewrite(text.slice(link.stop, end), true);
    } else {
      const span = text.slice(match.index, end);
      output += link || bracketed ? span : rewrite(span, inLabel);
    }
    tokens.lastIndex = cursor = end;
  }
  return output + text.slice(cursor);
}

export const mergeNote = ref => `Merges after: ${ref} (same release, builds now)`;
// Only a note from a picker-visible declaration can restore a build prerequisite.
const ORIGIN = "<!-- forge:release-dependency";
const originMarker = n => `${ORIGIN}:#${n} -->`;
const MARKED_ISSUE = new RegExp(originMarker("(\\d+)"));
const LEGACY_ORIGIN = `${ORIGIN} -->`;
const NOTE_SLOT = new RegExp(mergeNote("#ISSUE").replace(/[()]/g, "\\$&").replace("ISSUE", "(\\d+)"), "g");

function markedNote(line) {
  const numbered = MARKED_ISSUE.exec(line);
  if (numbered) return { issue: Number(numbered[1]), marker: numbered[0] };
  const markerAt = line.indexOf(LEGACY_ORIGIN);
  if (markerAt < 0) return null;
  const notes = [...line.slice(0, markerAt).matchAll(NOTE_SLOT)];
  return notes.length === 1 ? { issue: Number(notes[0][1]), marker: LEGACY_ORIGIN } : null;
}

export function rewriteReleaseDependencies(body, peers, repo, self, members) {
  const lines = body.split(/(\r?\n)/);
  const origins = new Set(lines.map(line => markedNote(line)?.issue).filter(n => n !== undefined));
  const local = repo.toLowerCase();
  const restored = new Set();
  const moves = new Set();
  const result = [];
  const eol = lines[1] || "\n";

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const marked = markedNote(line);
    const note = marked?.issue;
    if (note !== undefined && note !== self && members && !members.has(note)) {
      const declaration = `Depends on: #${note}`;
      const replacement = [];
      if (line !== `${mergeNote(`#${note}`)} ${marked.marker}`) {
        const markerAt = line.indexOf(marked.marker);
        const start = line[markerAt - 1] === " " ? markerAt - 1 : markerAt;
        replacement.push(line.slice(0, start) + line.slice(markerAt + marked.marker.length));
      }
      if (!restored.has(note) && !lines.includes(declaration)) replacement.push(declaration);
      if (replacement.length) result.push(replacement.join(lines[i + 1] || eol), lines[i + 1]);
      restored.add(note);
      continue;
    }
    const match = DEPENDENCY.exec(line);
    const moved = new Set();
    const residual = match && rewriteReferences(match[2], local, self, peers, moved);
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
