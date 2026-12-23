import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import { Link, useInRouterContext, useLocation } from 'react-router-dom';
import remarkGfm from 'remark-gfm';
import type { ProjectResponse } from '../../shared/contracts.js';
import { api } from '../api/client.js';
import { highlightCode } from '../lib/highlightCode.js';
import { remarkIssueKeys, type MdNode } from '../lib/issueKeys.js';

const COMMENT_ONLY = /^\s*(?:<!--(?:(?!-->)[\s\S])*-->\s*)+$/;

export const IssueKeyPrefixContext = createContext<readonly string[]>([]);

export function IssueKeyPrefixProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const [prefixes, setPrefixes] = useState<readonly string[]>([]);

  useEffect(() => {
    let cancelled = false;
    api<ProjectResponse[]>('/api/v1/projects')
      .then((rows) => {
        if (!cancelled) setPrefixes(rows.map((row) => row.keyPrefix));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [location.pathname]);

  return (
    <IssueKeyPrefixContext.Provider value={prefixes}>{children}</IssueKeyPrefixContext.Provider>
  );
}

// Without raw HTML, comments (the refine block markers) would print as text.
// Code blocks and code spans are separate node types, so they keep theirs.
function remarkHideComments() {
  const strip = (node: MdNode): void => {
    if (node.children === undefined) return;
    node.children = node.children.filter(
      (child) => child.type !== 'html' || !COMMENT_ONLY.test(child.value ?? ''),
    );
    node.children.forEach(strip);
  };
  return strip;
}

function safeUrl(url: string | undefined): string | undefined {
  if (url === undefined || url === '') return undefined;
  const transformed = defaultUrlTransform(url);
  return transformed === '' ? undefined : transformed;
}

function isAppPath(href: string): boolean {
  return href.startsWith('/') && !href.startsWith('//');
}

function MarkdownLink({
  href,
  title,
  children,
}: {
  href?: string;
  title?: string;
  children?: ReactNode;
}) {
  const inRouter = useInRouterContext();
  const safe = safeUrl(href);
  if (safe === undefined) return <span>{children}</span>;
  if (inRouter && isAppPath(safe)) {
    return (
      <Link to={safe} title={title}>
        {children}
      </Link>
    );
  }
  const external = /^https?:\/\//i.test(safe);
  return external ? (
    <a href={safe} title={title} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ) : (
    <a href={safe} title={title}>
      {children}
    </a>
  );
}

function textFromNode(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textFromNode).join('');
  if (typeof node === 'object' && 'props' in node) {
    return textFromNode((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return '';
}

function languageFromClass(className: string | undefined): string | undefined {
  const match = /language-([A-Za-z0-9_+-]+)/.exec(className ?? '');
  return match?.[1];
}

function CodeBlock({ code, language }: { code: string; language: string | undefined }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="markdown-code">
      <button
        type="button"
        className="markdown-copy"
        aria-label={copied ? 'Copied' : 'Copy code'}
        onClick={() => void copy()}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
      <pre>
        <code className={language === undefined ? undefined : `language-${language}`}>
          {highlightCode(code, language)}
        </code>
      </pre>
    </div>
  );
}

export default function Markdown({ children }: { children: string }) {
  const prefixes = useContext(IssueKeyPrefixContext);
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkHideComments, remarkIssueKeys(prefixes)]}
        urlTransform={defaultUrlTransform}
        components={{
          a: ({ href, children: linkChildren, title }) => (
            <MarkdownLink href={href} title={title}>
              {linkChildren}
            </MarkdownLink>
          ),
          img: ({ src, alt, title }) => {
            const safe = safeUrl(typeof src === 'string' ? src : undefined);
            if (safe === undefined) return null;
            return <img src={safe} alt={alt ?? ''} title={title} />;
          },
          table: ({ children: tableChildren }) => (
            <div className="markdown-table-wrap">
              <table>{tableChildren}</table>
            </div>
          ),
          pre: ({ children: preChildren }) => {
            const child = Array.isArray(preChildren) ? preChildren[0] : preChildren;
            const className =
              child !== null &&
              typeof child === 'object' &&
              'props' in child &&
              typeof (child as { props?: { className?: unknown } }).props?.className === 'string'
                ? ((child as { props: { className: string } }).props.className)
                : undefined;
            const code = textFromNode(preChildren).replace(/\n$/, '');
            return <CodeBlock code={code} language={languageFromClass(className)} />;
          },
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
