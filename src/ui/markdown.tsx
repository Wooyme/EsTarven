import type { ReactNode } from 'react';
import { DEFAULT_LEAK_CATEGORIES, stripMetadataLeaks } from '../validators/metadata-leak.ts';

/**
 * Strip internal filenames, YAML frontmatter, machine IDs, hashes, confidence scores,
 * and Observer scheduling terms so player-facing views stay purely narrative (`AGENTS.md` #1).
 */
export function cleanNarrativeMarkdown(raw: string | undefined | null): string {
  return stripMetadataLeaks(raw, {
    categories: DEFAULT_LEAK_CATEGORIES,
    stripYamlFrontmatter: true,
    collapseBlankLines: true,
  });
}

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={`b-${key++}`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={`c-${key++}`}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(<em key={`i-${key++}`}>{token.slice(1, -1)}</em>);
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export interface SafeMarkdownProps {
  text: string | undefined | null;
  emptyText?: string;
  className?: string;
}

/**
 * Pure React narrative Markdown renderer (zero dangerouslySetInnerHTML).
 */
export function SafeMarkdown({ text, emptyText = '暂无内容', className }: SafeMarkdownProps) {
  const cleaned = cleanNarrativeMarkdown(text);
  if (!cleaned) {
    return <div className={className ?? 'tv-md-body'}>{emptyText}</div>;
  }

  const lines = cleaned.split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre key={`pre-${blockKey++}`}>
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const level = heading[1].length;
      const content = renderInline(heading[2].trim());
      if (level === 1) blocks.push(<h1 key={`h-${blockKey++}`}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={`h-${blockKey++}`}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={`h-${blockKey++}`}>{content}</h3>);
      else blocks.push(<h4 key={`h-${blockKey++}`}>{content}</h4>);
      i += 1;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(<blockquote key={`q-${blockKey++}`}>{renderInline(quoteLines.join(' '))}</blockquote>);
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(<li key={`li-${items.length}`}>{renderInline(lines[i].trim().replace(/^[-*+]\s+/, ''))}</li>);
        i += 1;
      }
      blocks.push(<ul key={`ul-${blockKey++}`}>{items}</ul>);
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(<li key={`oli-${items.length}`}>{renderInline(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>);
        i += 1;
      }
      blocks.push(<ol key={`ol-${blockKey++}`}>{items}</ol>);
      continue;
    }

    const paragraphLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trim().startsWith('```') &&
      !/^(#{1,4})\s+/.test(lines[i].trim()) &&
      !lines[i].trim().startsWith('>') &&
      !/^[-*+]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim())
    ) {
      paragraphLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push(<p key={`p-${blockKey++}`}>{renderInline(paragraphLines.join(' '))}</p>);
  }

  return <div className={className ?? 'tv-md-body'}>{blocks}</div>;
}
