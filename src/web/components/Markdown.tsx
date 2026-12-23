import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

const COMMENT_ONLY = /^\s*(?:<!--(?:(?!-->)[\s\S])*-->\s*)+$/;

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

export default function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkHideComments]}
      components={{
        a: ({ href, children, title }) => {
          const external = href !== undefined && /^https?:\/\//i.test(href);
          return external ? (
            <a href={href} title={title} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ) : (
            <a href={href} title={title}>
              {children}
            </a>
          );
        },
      }}
    >
      {children}
    </ReactMarkdown>
    </div>
  );
}
