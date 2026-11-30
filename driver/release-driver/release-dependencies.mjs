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

// Index the pairs once so deeply nested literal brackets stay cheap to scan.
function bracketPairs(text) {
  const pairs = new Map(), open = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "[") open.push(i);
    else if (text[i] === "]" && open.length) pairs.set(open.pop(), i);
  }
  return pairs;
}

export function bracketReference(text, start, pairs = bracketPairs(text)) {
  const labelEnd = pairs.get(start);
  if (labelEnd === undefined) return null;
  const end = labelEnd + 1;
  const label = text.slice(start + 1, labelEnd);
  const link = text[end] === "(" ? inlineDestination(text, end) : null;
  if (link) return { labelEnd, end: link.end, link };
  const referenceEnd = pairs.get(end);
  if (referenceEnd !== undefined) {
    return { labelEnd, end: referenceEnd + 1, name: text.slice(end + 1, referenceEnd) || label };
  }
  return { labelEnd, end, name: label };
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

const HTML_BLOCK_ENDS = [
  [/^<(?:script|pre|style|textarea)(?:[ \t>]|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^<!--/, /-->/],
  [/^<\?/, /\?>/],
  [/^<![A-Z]/i, />/],
  [/^<!\[CDATA\[/, /\]\]>/],
  [/^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|\/?>|$)/i, /^$/],
];
const HTML_TAG = /^(?:<\/[a-z][\w-]*[ \t]*>|<[a-z][\w-]*(?:[ \t]+[a-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'=<>\x60]+))?)*[ \t]*\/?>)[ \t]*$/i;
const QUOTE = /^ {0,3}> ?/;
const LIST_ITEM = /^( {0,3}(?:[-+*]|\d{1,9}[.)]))( +|$)/;
const THEMATIC_BREAK = /^(?:(?:\* *){3,}|(?:- *){3,}|(?:_ *){3,})$/;
const DEFINITION = /\[((?:\\[^\n]|[^[\]\\]){1,999})\]: *(?:\n *)?/y;
const DEFINITION_TITLE = /(?: +|\n *)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)) *(?:\n|$)/y;

// Definitions form a prefix of a paragraph. Keep the first definition globally,
// including those inside list items and block quotes.
function collectDefinitions(paragraph, definitions) {
  const text = paragraph.join("\n");
  const pattern = new RegExp(DEFINITION);
  const title = new RegExp(DEFINITION_TITLE);
  while (pattern.lastIndex < text.length) {
    const match = pattern.exec(text);
    if (!match || !referenceKey(match[1])) break;
    const end = text.indexOf("\n", pattern.lastIndex);
    const destinationLine = text.slice(pattern.lastIndex, end < 0 ? text.length : end);
    const raw = /^(?:<[^<>\n]*>|(?:\\.|[^\s<>])+)/.exec(destinationLine)?.[0];
    if (!raw || (raw[0] !== "<" && inlineDestination("(" + raw + ")", 0)?.end !== raw.length + 2)) break;
    title.lastIndex = pattern.lastIndex + raw.length;
    const hasTitle = title.test(text);
    if (!hasTitle && destinationLine.slice(raw.length).trim()) break;
    const key = referenceKey(match[1]);
    if (!definitions.has(key)) definitions.set(key, raw.replace(/^<|>$/g, ""));
    pattern.lastIndex = hasTitle ? title.lastIndex : end < 0 ? text.length : end + 1;
  }
}

function referenceDefinitions(lines) {
  const definitions = new Map();
  const containers = [];
  let paragraph = [], fence, htmlEnd;
  const endParagraph = () => {
    if (paragraph.length) collectDefinitions(paragraph, definitions);
    paragraph = [];
  };

  for (let i = 0; i < lines.length; i += 2) {
    let column = 0;
    let line = lines[i].replace(/./g, char => {
      const width = char === "\t" ? 4 - column % 4 : 1;
      column += width;
      return char === "\t" ? " ".repeat(width) : char;
    });
    let depth = 0;
    for (const container of containers) {
      const prefix = container === "quote" ? QUOTE.exec(line)?.[0]
        : line.startsWith(" ".repeat(container)) ? " ".repeat(container)
        : !line.trim() ? line : undefined;
      if (prefix === undefined) break;
      line = line.slice(prefix.length);
      depth++;
    }
    if (depth < containers.length) {
      // An unmarked line can continue a quoted or listed paragraph. A
      // definition on such a line cannot end that paragraph.
      if (paragraph.length && /^ *\[/.test(line)) {
        paragraph.push(line.trimStart());
        continue;
      }
      containers.length = depth;
      endParagraph();
      fence = htmlEnd = undefined;
    }

    if (fence) {
      const closing = /^ {0,3}(\x60+|~+) *$/.exec(line)?.[1];
      if (closing?.[0] === fence[0] && closing.length >= fence.length) fence = undefined;
      continue;
    }
    if (htmlEnd) {
      if (htmlEnd.test(line.trim())) htmlEnd = undefined;
      continue;
    }

    for (;;) {
      const quote = QUOTE.exec(line)?.[0];
      const list = LIST_ITEM.exec(line);
      if (quote) {
        endParagraph();
        containers.push("quote");
        line = line.slice(quote.length);
      } else if (list && !THEMATIC_BREAK.test(line.trim()) &&
        (!paragraph.length || (list[2] && /^(?:[-+*]|1[.)])$/.test(list[1].trim())))) {
        endParagraph();
        const indent = list[1].length + (list[2].length > 4 ? 1 : list[2].length || 1);
        containers.push(indent);
        line = line.slice(indent);
      } else {
        break;
      }
    }

    const content = line.trimStart();
    if (!content) {
      endParagraph();
      continue;
    }
    if (line.length - content.length >= 4) {
      if (paragraph.length) paragraph.push(line);
      continue;
    }
    const opening = /^(\x60{3,}(?!\x60)(?=[^\x60]*$)|~{3,})/.exec(content)?.[1];
    const html = HTML_BLOCK_ENDS.find(([start]) => start.test(content))?.[1]
      ?? (!paragraph.length && HTML_TAG.test(content) ? /^$/ : undefined);
    if (opening || html || /^#{1,6}(?: |$)/.test(content) || THEMATIC_BREAK.test(content.trim()) ||
      (paragraph.length && /^(?:=+|-+) *$/.test(content))) {
      endParagraph();
      fence = opening;
      htmlEnd = html && !html.test(content) ? html : undefined;
    } else {
      paragraph.push(content);
    }
  }
  endParagraph();
  return definitions;
}

function rewriteReferences(text, repo, self, peers, moved, definitions, depth = 0, inLabel = depth > 0) {
  if (depth >= 8) return text;
  const tokens = new RegExp(TOKEN);
  const move = (ref, qualified, number, linked) => {
    const n = Number(number);
    if ((qualified && qualified.toLowerCase() !== repo) || n === self || !peers.has(n)) return ref;
    moved.add(n);
    return linked ? ref.replace("#", "&num;") : "";
  };
  const rewrite = (span, linked) => span.replace(HASH, (ref, qualifier, number) => move(ref, qualifier, number, linked));
  let output = "", cursor = 0, pairs;
  for (let match; (match = tokens.exec(text));) {
    const token = match[0];
    let end = tokens.lastIndex, link, labelEnd, referenceName;
    const bracketed = token.endsWith("[");
    if (bracketed) {
      const reference = bracketReference(text, end - 1, pairs ??= bracketPairs(text));
      if (!reference) continue;
      ({ end, labelEnd, link, name: referenceName } = reference);
      if (!link && definitions.size && referenceName !== undefined) {
        const destination = definitions.get(referenceKey(referenceName));
        if (destination !== undefined) link = { destination };
      }
      if (!link) {
        if (depth >= 7) continue;
        const label = text.slice(match.index + token.length, labelEnd);
        const cleaned = rewriteReferences(label, repo, self, peers, moved, definitions, depth + 1, inLabel);
        const collapsed = text.slice(labelEnd + 1, end) === "[]";
        if (cleaned === label) continue;
        output += text.slice(cursor, match.index) + cleaned.trim();
        tokens.lastIndex = cursor = collapsed ? end : labelEnd + 1;
        continue;
      }
    } else if (!token.match(/^(?:[\w.-]+\/[\w.-]+)?#/)) {
      link = { start: match.index, stop: end, destination: token.replace(/^<|>$/g, "") };
    }
    output += text.slice(cursor, match.index);
    if (link && linkRepository(link.destination, repo, self) === repo) {
      if (bracketed) {
        const label = rewriteReferences(text.slice(match.index + token.length, labelEnd), repo, self, peers, moved, definitions, depth + 1);
        if (link.start === undefined) {
          const suffix = text.slice(labelEnd + 1, end);
          const cleaned = rewrite(suffix, false);
          const labelChanged = label !== text.slice(match.index + token.length, labelEnd);
          output += token + label + "]";
          if (cleaned !== suffix || (labelChanged && (suffix === "" || suffix === "[]"))) {
            // Keep the link working when its original reference name no longer
            // fits on the dependency line. Leave the shared definition intact.
            const destination = link.destination.replace(HASH, ref => ref.replace("#", "&num;"));
            output += `(<${destination}>)`;
            for (const ref of cleaned.matchAll(HASH)) output += ` ${ref[0]}`;
          } else {
            output += suffix;
          }
          tokens.lastIndex = cursor = end;
          continue;
        }
        output += token + label;
        output += text.slice(labelEnd, link.start);
      }
      const destination = text.slice(link.start, link.stop);
      const fragment = destination.indexOf("#");
      output += fragment < 0 ? destination : destination.slice(0, fragment) + rewrite(destination.slice(fragment), true);
      output += rewriteReferences(text.slice(link.stop, end), repo, self, peers, moved, definitions, depth + 1);
    } else {
      const span = text.slice(match.index, end);
      output += link ? span : rewrite(span, inLabel);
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
  const definitions = referenceDefinitions(lines);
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
