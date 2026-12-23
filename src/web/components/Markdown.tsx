import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import { Link, useInRouterContext, useLocation } from 'react-router-dom';
import remarkGfm from 'remark-gfm';
import type { ProjectResponse } from '../../shared/contracts.js';
import { api, apiBlob, ApiError } from '../api/client.js';
import { attachmentIdFromUrl } from '../lib/attachments.js';
import { highlightCode } from '../lib/highlightCode.js';
import { remarkIssueKeys, type MdNode } from '../lib/issueKeys.js';

const COMMENT_ONLY = /^\s*(?:<!--(?:(?!-->)[\s\S])*-->\s*)+$/;

export const IssueKeyPrefixContext = createContext<readonly string[]>([]);
export const AttachmentIndexContext = createContext<ReadonlySet<number> | null>(null);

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

export function AttachmentIndexProvider({
  ids,
  children,
}: {
  ids: readonly number[] | null;
  children: ReactNode;
}) {
  const idsKey = ids === null ? null : ids.join(',');
  const value = useMemo(() => (ids === null ? null : new Set(ids)), [idsKey]);
  return <AttachmentIndexContext.Provider value={value}>{children}</AttachmentIndexContext.Provider>;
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

function goneLabel(children: ReactNode, fallback: string): string {
  const text = textFromNode(children).trim();
  return text === '' ? fallback : `${text} is gone`;
}

async function attachmentMissing(href: string): Promise<boolean> {
  try {
    const response = await fetch(href, { method: 'GET', credentials: 'include' });
    await response.body?.cancel();
    return response.status === 404;
  } catch {
    return false;
  }
}

function useAttachmentGone(attachmentId: number | null, href: string | undefined): [boolean, () => void] {
  const known = useContext(AttachmentIndexContext);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    if (attachmentId === null || href === undefined) {
      setGone(false);
      return;
    }
    if (known !== null && known.has(attachmentId)) {
      setGone(false);
      return;
    }
    if (known === null) return;
    let cancelled = false;
    void attachmentMissing(href).then((missing) => {
      if (!cancelled && missing) setGone(true);
    });
    return () => {
      cancelled = true;
    };
  }, [attachmentId, href, known]);

  return [gone, () => setGone(true)];
}

function FullSizeImage({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt: string;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  return (
    <div
      ref={dialogRef}
      className="markdown-image-full"
      role="dialog"
      aria-modal="true"
      aria-label={alt !== '' ? alt : 'Full size image'}
      tabIndex={-1}
      onClick={onClose}
    >
      <div className="markdown-image-full-stage">
        <img src={src} alt={alt} />
      </div>
    </div>
  );
}

function filenameFromDisposition(disposition: string): string {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1]);
    } catch {
      return encoded[1];
    }
  }
  const quoted = /filename="([^"]+)"/i.exec(disposition);
  return quoted?.[1] ?? 'download';
}

async function openAttachment(
  href: string,
  onGone: () => void,
): Promise<void> {
  try {
    const file = await apiBlob(href);
    const objectUrl = URL.createObjectURL(file.blob);
    if (file.disposition.startsWith('inline')) {
      window.open(objectUrl, '_blank', 'noopener,noreferrer');
    } else {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filenameFromDisposition(file.disposition);
      link.click();
    }
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) onGone();
  }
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
  const attachmentId = safe === undefined ? null : attachmentIdFromUrl(safe);
  const [gone, markGone] = useAttachmentGone(attachmentId, safe);
  if (safe === undefined) return <span>{children}</span>;
  if (attachmentId !== null && gone) {
    return <span className="markdown-file-gone">{goneLabel(children, 'This file is gone')}</span>;
  }
  if (attachmentId !== null) {
    return (
      <a
        href={safe}
        title={title}
        onClick={(event: MouseEvent<HTMLAnchorElement>) => {
          event.preventDefault();
          void openAttachment(safe, markGone);
        }}
      >
        {children}
      </a>
    );
  }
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

function MarkdownImage({
  src,
  alt,
  title,
}: {
  src?: string;
  alt?: string;
  title?: string;
}) {
  const [fullSize, setFullSize] = useState(false);
  const mountedRef = useRef(true);
  const safe = safeUrl(typeof src === 'string' ? src : undefined);
  const hrefRef = useRef(safe);
  hrefRef.current = safe;
  const attachmentId = safe === undefined ? null : attachmentIdFromUrl(safe);
  const [gone, markGone] = useAttachmentGone(attachmentId, safe);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (safe === undefined) return null;
  if (attachmentId !== null && gone) {
    return (
      <span className="markdown-file-gone">
        {alt !== undefined && alt !== '' ? `${alt} is gone` : 'This file is gone'}
      </span>
    );
  }
  const image = (
    <img
      src={safe}
      alt={alt ?? ''}
      title={title}
      onError={() => {
        if (attachmentId === null) return;
        void attachmentMissing(safe).then((missing) => {
          if (mountedRef.current && missing && hrefRef.current === safe) markGone();
        });
      }}
    />
  );
  if (attachmentId === null) return image;
  return (
    <>
      <button
        type="button"
        className="markdown-image-link"
        onClick={() => setFullSize(true)}
      >
        {image}
      </button>
      {fullSize && (
        <FullSizeImage src={safe} alt={alt ?? ''} onClose={() => setFullSize(false)} />
      )}
    </>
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

const markdownComponents: Components = {
  a: ({ href, children: linkChildren, title }) => (
    <MarkdownLink href={href} title={title}>
      {linkChildren}
    </MarkdownLink>
  ),
  img: ({ src, alt, title }) => (
    <MarkdownImage
      src={typeof src === 'string' ? src : undefined}
      alt={alt}
      title={title}
    />
  ),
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
};

export default function Markdown({ children }: { children: string }) {
  const prefixes = useContext(IssueKeyPrefixContext);
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkHideComments, remarkIssueKeys(prefixes)]}
        urlTransform={defaultUrlTransform}
        components={markdownComponents}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
