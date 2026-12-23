import { createElement, type ReactNode } from 'react';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('go', go);
hljs.registerLanguage('java', java);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('python', python);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('yaml', yaml);

const LANGUAGE_ALIAS: Record<string, string> = {
  js: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  sh: 'bash',
  shell: 'bash',
  yml: 'yaml',
  html: 'xml',
  md: 'markdown',
};

export function resolveHighlightLanguage(language: string | undefined): string | null {
  if (language === undefined || language === '') return null;
  const normalized = LANGUAGE_ALIAS[language.toLowerCase()] ?? language.toLowerCase();
  return hljs.getLanguage(normalized) === undefined ? null : normalized;
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (entity, body: string) => {
    if (body === 'amp') return '&';
    if (body === 'lt') return '<';
    if (body === 'gt') return '>';
    if (body === 'quot') return '"';
    if (body === 'apos' || body === '#39' || body === '#x27') return "'";
    if (body.startsWith('#x') || body.startsWith('#X')) {
      return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    }
    if (body.startsWith('#')) {
      return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    }
    return entity;
  });
}

function parseHighlightedHtml(html: string): ReactNode[] {
  let index = 0;

  function parse(stopAtClose: boolean): ReactNode[] {
    const nodes: ReactNode[] = [];
    let text = '';
    const flush = () => {
      if (text === '') return;
      nodes.push(decodeEntities(text));
      text = '';
    };

    while (index < html.length) {
      if (stopAtClose && html.startsWith('</span>', index)) {
        index += 7;
        flush();
        return nodes;
      }
      if (html.startsWith('<span class="', index)) {
        flush();
        index += 13;
        const classEnd = html.indexOf('"', index);
        const className = html.slice(index, classEnd);
        index = html.indexOf('>', classEnd) + 1;
        nodes.push(
          createElement('span', { className, key: `${String(index)}-${className}` }, ...parse(true)),
        );
        continue;
      }
      text += html[index];
      index += 1;
    }
    flush();
    return nodes;
  }

  return parse(false);
}

export function highlightCode(code: string, language: string | undefined): ReactNode {
  const resolved = resolveHighlightLanguage(language);
  if (resolved === null) return code;
  try {
    const html = hljs.highlight(code, { language: resolved, ignoreIllegals: true }).value;
    return parseHighlightedHtml(html);
  } catch {
    return code;
  }
}
