import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export default function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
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
