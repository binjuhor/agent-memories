import { element } from "./dom.js";

// Memories hold arbitrary agent output, so everything is built as DOM nodes and never parsed as HTML.

const FENCE = /^\s*(`{3,}|~{3,})\s*([^`]*)$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
const RULE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const QUOTE = /^\s{0,3}>\s?/;
const LIST_ITEM = /^(\s*)([-*+•]|\d{1,9}[.)])\s+(\S.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const MAX_DEPTH = 12;

// Emphasis markers must hug their text, so globs such as "app/*.js" and names such as "__init__" stay as typed.
const INLINE = new RegExp([
  /(?<ticks>(?<!`)`+(?!`))(?<code>.+?)(?<!`)\k<ticks>(?!`)/,
  /\*\*\*(?=\S)(?<both>.+?)(?<=\S)\*\*\*/,
  /\*\*(?=\S)(?<bold>.+?)(?<=\S)\*\*/,
  /(?<![\w*/])\*(?=\S)(?<star>[^*]+?)(?<=\S)\*(?![\w*])/,
  /(?<!\w)_(?=\S)(?<under>[^_]+?)(?<=\S)_(?!\w)/,
  /~~(?=\S)(?<strike>.+?)(?<=\S)~~/,
  /\[(?<label>[^\]]+)\]\((?<target>[^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)/,
  /(?<url>https?:\/\/[^\s<>"'`*|]*[^\s<>"'`*|.,;:!?)\]])/,
  /(?<=^|\s)(?<arrow><->|->|=>|<-)(?=\s|$)/,
].map(({ source }) => source).join("|"), "g");
const ARROWS = { "->": "→", "=>": "⇒", "<-": "←", "<->": "↔" };
const SAFE_LINK = /^(?:https?:\/\/|mailto:)/i;

function link(url, ...children) {
  return element("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, ...children);
}

/** Bold, italic, strikethrough, code, links and arrows, as a list of nodes and strings. */
function inline(text) {
  const nodes = [];
  let end = 0;
  for (const match of text.matchAll(INLINE)) {
    const { code, both, bold, star, under, strike, label, target, url, arrow } = match.groups;
    nodes.push(text.slice(end, match.index));
    end = match.index + match[0].length;
    if (code) nodes.push(element("code", { textContent: code }));
    else if (both) nodes.push(element("strong", {}, element("em", {}, ...inline(both))));
    else if (bold) nodes.push(element("strong", {}, ...inline(bold)));
    else if (star || under) nodes.push(element("em", {}, ...inline(star || under)));
    else if (strike) nodes.push(element("del", {}, ...inline(strike)));
    // Local paths and unsafe schemes cannot be opened from here, so they stay visible as text.
    else if (label) nodes.push(...(SAFE_LINK.test(target) ? [link(target, label)] : [`${label} (${target})`]));
    else if (url) nodes.push(link(url, url));
    else if (arrow) nodes.push(ARROWS[arrow]);
  }
  nodes.push(text.slice(end));
  return nodes.filter((node) => node !== "");
}

function tableCells(line) {
  return line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));
}

function isTableStart(lines, index) {
  const divider = lines[index + 1];
  return lines[index].includes("|") && divider?.includes("|") && TABLE_DIVIDER.test(divider)
    && tableCells(lines[index]).length === tableCells(divider).length;
}

function parseTable(lines, start) {
  const header = tableCells(lines[start]);
  const aligns = tableCells(lines[start + 1]).map((cell) => {
    if (!cell.endsWith(":")) return "";
    return cell.startsWith(":") ? "center" : "right";
  });
  const row = (tag, cells) => element("tr", {},
    ...header.map((_, column) => element(tag, { className: aligns[column] }, ...inline(cells[column] ?? ""))));
  const rows = [];
  let next = start + 2;
  while (next < lines.length && lines[next].includes("|")) rows.push(row("td", tableCells(lines[next++])));
  const table = element("table", {}, element("thead", {}, row("th", header)), element("tbody", {}, ...rows));
  return { node: element("div", { className: "table" }, table), next };
}

function parseCode(lines, start) {
  const [, fence] = lines[start].match(FENCE);
  const indent = lines[start].search(/\S/);
  const code = [];
  let next = start + 1;
  while (next < lines.length) {
    const line = lines[next++];
    const closing = line.trim();
    if (closing.length >= fence.length && closing === fence[0].repeat(closing.length)) break;
    code.push(line.slice(Math.min(indent, Math.max(0, line.search(/\S|$/)))));
  }
  return { node: element("pre", {}, element("code", { textContent: code.join("\n") })), next };
}

function parseList(lines, start, depth) {
  const [, { length: indent }, marker] = lines[start].match(LIST_ITEM);
  const ordered = /\d/.test(marker);
  const list = element(ordered ? "ol" : "ul", ordered ? { start: parseInt(marker, 10) } : {});
  let next = start;
  while (next < lines.length) {
    const match = lines[next].match(LIST_ITEM);
    if (!match || match[1].length !== indent || /\d/.test(match[2]) !== ordered || RULE.test(lines[next])) break;
    const item = [match[3].replace(/^\[ \]\s/, "☐ ").replace(/^\[x\]\s/i, "☑ ")];
    const textColumn = lines[next].length - match[3].length;
    next++;
    // Deeper lines belong to this item. A blank line only does when a deeper line or another item follows it.
    while (next < lines.length) {
      const column = lines[next].search(/\S/);
      if (column === -1) {
        let following = next + 1;
        while (following < lines.length && !lines[following].trim()) following++;
        if (following === lines.length) break;
        if (lines[following].search(/\S/) <= indent) {
          if (LIST_ITEM.test(lines[following])) next = following;
          break;
        }
        item.push("");
      } else if (column > indent) {
        item.push(lines[next].slice(Math.min(column, textColumn)));
      } else break;
      next++;
    }
    list.append(element("li", {}, ...blocks(item, depth + 1)));
  }
  return { node: list, next };
}

function blocks(lines, depth = 0) {
  if (depth > MAX_DEPTH) return [element("p", { textContent: lines.join("\n") })];
  const nodes = [];
  let paragraph = [];
  const flush = () => {
    if (!paragraph.length) return;
    // Agents rely on single line breaks, so they are kept instead of being joined into one line.
    nodes.push(element("p", {}, ...paragraph.flatMap((line, index) => (
      index ? [element("br"), ...inline(line)] : inline(line)))));
    paragraph = [];
  };
  const add = ({ node, next }) => {
    flush();
    nodes.push(node);
    return next;
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const heading = line.match(HEADING);
    if (!line.trim()) {
      flush();
      index++;
    } else if (FENCE.test(line)) {
      index = add(parseCode(lines, index));
    } else if (heading) {
      // The page title is h1, so headings inside a memory start one level below it.
      const tag = `h${Math.min(6, heading[1].length + 1)}`;
      index = add({ node: element(tag, {}, ...inline(heading[2])), next: index + 1 });
    } else if (RULE.test(line)) {
      index = add({ node: element("hr"), next: index + 1 });
    } else if (QUOTE.test(line)) {
      const quoted = [];
      let next = index;
      while (next < lines.length && QUOTE.test(lines[next])) quoted.push(lines[next++].replace(QUOTE, ""));
      index = add({ node: element("blockquote", {}, ...blocks(quoted, depth + 1)), next });
    } else if (LIST_ITEM.test(line)) {
      index = add(parseList(lines, index, depth));
    } else if (isTableStart(lines, index)) {
      index = add(parseTable(lines, index));
    } else {
      paragraph.push(line.trim());
      index++;
    }
  }
  flush();
  return nodes;
}

/** Turns Markdown text into DOM nodes. */
export function renderMarkdown(text) {
  return blocks(text.replace(/\r\n?/g, "\n").replaceAll("\t", "    ").split("\n"));
}

/** One line of Markdown as plain text, for titles. */
export function plainText(line) {
  const text = line.replace(/^\s*(?:#{1,6}|>|[-*+•])\s+/, "");
  return element("span", {}, ...inline(text)).textContent;
}
