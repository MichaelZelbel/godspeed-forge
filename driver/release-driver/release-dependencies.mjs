// Match the dependency lines read by the pinned Archon picker.
const DEPENDENCY = /^(\s*[-*]?\s*\**depends on\**:?\**\s*)(.*)$/i;
const TOKEN = /<https?:\/\/[^>]*>|!?\[|(?:https?:\/\/|\/\/[\w.-]+\/|\/[\w.-]+\/[\w.-]+\/)[^\s<>)]*|(?:[\w.-]+\/[\w.-]+)?#\d+/gi;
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
  destination = destination.replace(/\\([!-\/:-@\[-`{-~])/g, "$1")
    .replace(/&(?:#(\d+)|#x([\da-f]+)|(colon|sol|period|num|quest|amp));/gi, (entity, decimal, hex, name) => {
      if (name) return { colon: ":", sol: "/", period: ".", num: "#", quest: "?", amp: "&" }[name.toLowerCase()];
      const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    });
  const url = URL.parse(destination, `https://github.com/${repo}/issues/${issue || ""}`);
  return url?.hostname === "github.com" && ["http:", "https:"].includes(url.protocol)
    ? /^\/([\w.-]+\/[\w.-]+)(?:\/|$)/.exec(url.pathname)?.[1]?.toLowerCase()
    : undefined;
}

const referenceKey = text => text.trim().replace(/\s+/g, " ").toLowerCase();

function rewriteReferences(text, repo, self, peers, moved, definitions, depth = 0) {
  if (depth >= 8) return text;
  const inLabel = depth > 0;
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
    let end = tokens.lastIndex, link, labelEnd, referenceName;
    const bracketed = token.endsWith("[");
    if (bracketed) {
      labelEnd = closingDelimiter(text, end - 1, "[", "]");
      if (labelEnd < 0) continue;
      end = labelEnd + 1;
      const label = text.slice(match.index + token.length, labelEnd);
      if (text[end] === "(") {
        link = inlineDestination(text, end);
        if (link) end = link.end;
      } else if (text[end] === "[") {
        const reference = closingDelimiter(text, end, "[", "]");
        if (reference >= 0) {
          referenceName = text.slice(end + 1, reference) || label;
          end = reference + 1;
        }
      } else {
        referenceName = label;
        if (token === "[" && /^#\d+$/.test(label.trim()) && !definitions.has(referenceKey(label))) {
          const residual = rewrite(label, false);
          if (!residual.trim()) {
            output += text.slice(cursor, match.index);
            tokens.lastIndex = cursor = end;
            continue;
          }
        }
        // Annotated references, bracketed lists, and literal brackets may have no destination.
        const annotated = token === "[" && /^(?:[\w.-]+\/[\w.-]+)?#\d+\s+\(/.test(label.trim());
        if (!definitions.has(referenceKey(label)) &&
            (annotated || inLabel || /[,;]|\band\b/i.test(label) || text[match.index - 1] === "\\")) {
          link = { destination: `https://github.com/${repo}/issues/${self}` };
        }
      }
      if (!link && referenceName !== undefined) {
        const destination = definitions.get(referenceKey(referenceName));
        if (destination) link = { destination };
      }
    } else if (!token.match(/^(?:[\w.-]+\/[\w.-]+)?#/)) {
      link = { start: match.index, stop: end, destination: token.replace(/^<|>$/g, "") };
    }
    output += text.slice(cursor, match.index);
    if (link && linkRepository(link.destination, repo, self) === repo) {
      if (bracketed) {
        const label = rewriteReferences(text.slice(match.index + token.length, labelEnd), repo, self, peers, moved, definitions, depth + 1);
        output += token + label;
        if (link.start === undefined) {
          output += text.slice(labelEnd, end);
          tokens.lastIndex = cursor = end;
          continue;
        }
        output += text.slice(labelEnd, link.start);
      }
      const destination = text.slice(link.start, link.stop);
      const fragment = destination.indexOf("#");
      output += fragment < 0 ? destination : destination.slice(0, fragment) + rewrite(destination.slice(fragment), true);
      output += rewriteReferences(text.slice(link.stop, end), repo, self, peers, moved, definitions, depth + 1);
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
export const prerequisiteMergeNote = n => `${mergeNote(`#${n}`)} ${originMarker(n)}`;
const MARKED_ISSUE = new RegExp(`${originMarker("(\\d+)")}|${ORIGIN} -->`, "g");
const NOTE_SLOT = new RegExp(mergeNote("#ISSUE").replace(/[()]/g, "\\$&").replace("ISSUE", "(\\d+)"), "g");

function markedNotes(line) {
  let start = 0;
  return [...line.matchAll(MARKED_ISSUE)].flatMap(marker => {
    const span = line.slice(start, marker.index);
    const notes = [...span.matchAll(NOTE_SLOT)];
    const preceding = notes.at(-1);
    const paired = preceding && !span.slice(preceding.index + preceding[0].length).trim()
      && (!marker[1] || marker[1] === preceding[1]);
    const noteAt = paired ? start + preceding.index : undefined;
    start = marker.index + marker[0].length;
    const issue = marker[1] ?? (notes.length === 1 ? notes[0][1] : undefined);
    return issue === undefined ? [] : [{ issue: Number(issue), marker: marker[0], at: marker.index, noteAt }];
  });
}

export function rewriteReleaseDependencies(body, peers, repo, self, members) {
  const lines = body.split(/(\r?\n)/);
  const origins = new Set(lines.flatMap(line => markedNotes(line).map(note => note.issue)));
  const definitions = new Map();
  for (const definition of body.matchAll(/^ {0,3}\[([^\]\r\n]+)\]:[ \t]*(?:\r?\n[ \t]*(?!\[))?(?:<([^>\r\n]+)>|(\S+))/gm)) {
    const key = referenceKey(definition[1]);
    if (!definitions.has(key)) definitions.set(key, definition[2] || definition[3]);
  }
  const local = repo.toLowerCase();
  const restored = new Set();
  const moves = new Set();
  const result = [];
  const eol = lines[1] || "\n";

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const notes = markedNotes(line);
    const departed = notes.filter(({ issue }) => issue !== self && members && !members.has(issue));
    if (departed.length) {
      const replacement = [];
      let context = line;
      const joined = notes.length > 1;
      for (const { marker, at, noteAt } of departed.toReversed()) {
        const start = (joined ? noteAt : undefined) ?? (line[at - 1] === " " ? at - 1 : at);
        context = context.slice(0, start) + context.slice(at + marker.length);
      }
      if (context.trim() && (joined || context !== mergeNote(`#${departed[0].issue}`))) replacement.push(context);
      for (const { issue } of departed) {
        const declaration = `Depends on: #${issue}`;
        if (!restored.has(issue) && !lines.includes(declaration)) replacement.push(declaration);
        restored.add(issue);
      }
      if (replacement.length) result.push(replacement.join(lines[i + 1] || eol), lines[i + 1]);
      continue;
    }
    const match = DEPENDENCY.exec(line);
    const moved = new Set();
    const residual = match && rewriteReferences(match[2], local, self, peers, moved, definitions);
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
      if (!origins.has(n)) replacement.push(prerequisiteMergeNote(n));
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
