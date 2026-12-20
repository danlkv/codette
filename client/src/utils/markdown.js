// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

import { marked } from 'marked';
import DOMPurify from 'dompurify';
import katex from 'katex';

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function renderMath(tex, display) {
  try {
    return katex.renderToString(tex, { displayMode: display, throwOnError: false, output: 'html' });
  } catch {
    return esc(display ? `$$${tex}$$` : `$${tex}$`);
  }
}

// marked extension: tokenize $$...$$ (block) and $...$ (inline) before other rules
marked.use({
  extensions: [{
    name: 'math_block',
    level: 'block',
    start(src) { return src.indexOf('$$'); },
    tokenizer(src) {
      const m = src.match(/^\$\$([^$]*?)\$\$/s);
      if (m) return { type: 'math_block', raw: m[0], text: m[1].trim() };
    },
    renderer(token) {
      return `<div class="math-block">${renderMath(token.text, true)}</div>`;
    },
  }, {
    name: 'math_inline',
    level: 'inline',
    start(src) { return src.indexOf('$'); },
    tokenizer(src) {
      // avoid matching $$ and don't span newlines; pandoc boundary rules:
      // non-space after opening $, non-space before closing $, no digit
      // after closing $ — so currency pairs ("$2 and $3") stay literal
      const m = src.match(/^\$(?!\$)((?=\S)[^$\n]*?\S|\S)\$(?!\d)/);
      if (m) return { type: 'math_inline', raw: m[0], text: m[1] };
    },
    renderer(token) {
      return renderMath(token.text, false);
    },
  }],
});

marked.use({
  breaks: true,
  gfm: true,
  renderer: {
    code(token) {
      if (token.lang === 'mermaid') return `<div class="mermaid">${esc(token.text)}</div>`;
      return false;
    },
  },
});

export function renderMd(text) {
  return DOMPurify.sanitize(marked.parse(text || ''));
}

// Keep Markdown parsing (including reference definitions) scoped to the whole
// message. Only top-level fences become interactive components. A nested fence
// in a list or quote stays inside its Markdown container as ordinary code.
export function messageBlocks(text) {
  const blocks = [];
  let prose = [];
  function flush() {
    if (!prose.length) return;
    const html = DOMPurify.sanitize(marked.parser(prose));
    if (html.trim()) blocks.push({ kind: 'prose', html });
    prose = [];
  }
  for (const token of marked.lexer(text || '')) {
    if (token.type !== 'code' || !['sourcefile', 'htmlrender', 'mermaid'].includes(token.lang)) {
      prose.push(token);
      continue;
    }
    flush();
    // Marked also emits code tokens for unterminated fences. Never fetch a
    // partial path or run partial HTML. Match the opening delimiter and length.
    const raw = token.raw.trimEnd();
    const opening = raw.split('\n', 1)[0];
    const fence = opening.trimStart().match(/^`+|^~+/)?.[0];
    const last = raw.slice(raw.lastIndexOf('\n') + 1);
    if (!fence || !new RegExp('^ {0,3}' + fence[0] + '{' + fence.length + ',}$').test(last)) {
      blocks.push({ kind: 'pending', lang: token.lang, text: token.text });
    } else {
      blocks.push({ kind: token.lang, text: token.text });
    }
  }
  flush();
  return blocks;
}

export function fileSpec(text) {
  const [first, ...notes] = text.trim().split('\n');
  const match = first.match(/^(.+):([0-9,-]+)$/);
  const ranges = (match?.[2] ?? '').split(',').map(range => {
    const [start, end = start] = range.split('-').map(Number);
    return { start, end };
  }).filter(r => r.start > 0 && r.end >= r.start);
  const annotations = notes.flatMap(line => {
    const m = line.match(/^@(\d+)\s+(.*)/);
    return m ? [{ line: Number(m[1]), text: m[2] }] : [];
  });
  return { path: match?.[1] ?? first, ranges, annotations };
}
