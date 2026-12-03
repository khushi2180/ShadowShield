/**
 * Zero-dependency, fail-safe Markdown and code renderer for untrusted LLM responses.
 * Disables raw HTML execution completely, rejects unsafe URI schemes, disables
 * automatic external image loading, and runs safely under strict Webview CSP.
 */

export function escapeHtml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

export function sanitizeLinkUrl(rawUrl: string): string | null {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return null;
    }
    // Reject ASCII control characters & whitespace obfuscation (e.g. "java\tscript:")
    if (/[\u0000-\u0020\u007F]/.test(trimmed)) {
        return null;
    }
    // Reject protocol-relative URLs
    if (trimmed.startsWith('//')) {
        return null;
    }
    if (!/^https?:\/\//i.test(trimmed)) {
        return null;
    }
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
        return parsed.toString();
    } catch {
        return null;
    }
}

/**
 * Determines whether text actually contains Markdown formatting constructs.
 * Plain responses without Markdown syntax render verbatim inside <pre> so
 * multiline whitespace and exact plain text remain preserved cleanly.
 */
export function hasMarkdownSyntax(text: string): boolean {
    if (!text) {
        return false;
    }
    if (/(^|\n)[ \t]{0,3}(```|~~~)/.test(text)) {
        return true;
    }
    if (/(^|\n)[ \t]{0,3}#{1,6}[ \t]+\S/.test(text)) {
        return true;
    }
    if (/(^|\n)[ \t]{0,3}(?:[-*+]|\d+\.)[ \t]+\S/.test(text)) {
        return true;
    }
    if (/(^|\n)[ \t]{0,3}>[ \t]?.+/.test(text)) {
        return true;
    }
    if (/(^|\n)[ \t]*\|.+\|[ \t]*\n[ \t]*\|?[\s:-]+\|[\s|:-]*(\n|$)/.test(text)) {
        return true;
    }
    if (/\[[^\]\n]+\]\([^\)\n]+\)/.test(text)) {
        return true;
    }
    if (/`[^`\n]+`/.test(text)) {
        return true;
    }
    if (/\*\*[^*\n]+\*\*|__[^_\n]+__/.test(text)) {
        return true;
    }
    if (/(?:^|[^\w])\*[^*\s][^*\n]*\*(?:$|[^\w])/.test(text)) {
        return true;
    }
    return false;
}

const CODE_KEYWORDS = new Set([
    'async',
    'await',
    'break',
    'case',
    'catch',
    'class',
    'const',
    'continue',
    'default',
    'else',
    'enum',
    'export',
    'extends',
    'false',
    'finally',
    'fn',
    'for',
    'from',
    'function',
    'if',
    'impl',
    'import',
    'in',
    'interface',
    'let',
    'match',
    'mut',
    'new',
    'null',
    'private',
    'public',
    'pub',
    'return',
    'static',
    'struct',
    'switch',
    'throw',
    'trait',
    'true',
    'try',
    'type',
    'typeof',
    'undefined',
    'use',
    'var',
    'void',
    'while',
    'def',
    'elif',
    'None',
    'True',
    'False',
]);

/**
 * Single-pass syntax highlighter outputting escaped text inside fixed CSS token spans.
 * Guarantees 100% XSS safety and preserves exact raw character content in textContent.
 */
export function highlightSafeCode(rawCode: string, _lang: string): string {
    const tokenPattern =
        /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\\n])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

    let out = '';
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = tokenPattern.exec(rawCode)) !== null) {
        if (match.index > lastIndex) {
            out += escapeHtml(rawCode.slice(lastIndex, match.index));
        }
        const tok = match[0];
        if (tok.startsWith('//') || tok.startsWith('#') || tok.startsWith('/*')) {
            out += `<span class="tok-cmt">${escapeHtml(tok)}</span>`;
        } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
            out += `<span class="tok-str">${escapeHtml(tok)}</span>`;
        } else if (/^\d/.test(tok)) {
            out += `<span class="tok-num">${escapeHtml(tok)}</span>`;
        } else if (CODE_KEYWORDS.has(tok)) {
            out += `<span class="tok-kw">${escapeHtml(tok)}</span>`;
        } else {
            out += escapeHtml(tok);
        }
        lastIndex = tokenPattern.lastIndex;
    }

    if (lastIndex < rawCode.length) {
        out += escapeHtml(rawCode.slice(lastIndex));
    }

    return out;
}

function renderEmphasisAndCode(text: string): string {
    // Parse inline code, bold, and italic strictly without letting raw HTML through.
    const inlineToken =
        /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|(?<!\*)\*[^*\s][^*\n]*(?<!\s)\*(?!\*)|(?<!\w)_[^_\s][^_\n]*(?<!\s)_(?!\w))/g;
    let out = '';
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = inlineToken.exec(text)) !== null) {
        if (match.index > lastIndex) {
            out += escapeHtml(text.slice(lastIndex, match.index));
        }
        const tok = match[0];
        if (tok.startsWith('`') && tok.endsWith('`')) {
            out += `<code class="md-inline-code">${escapeHtml(tok.slice(1, -1))}</code>`;
        } else if (
            (tok.startsWith('**') && tok.endsWith('**')) ||
            (tok.startsWith('__') && tok.endsWith('__'))
        ) {
            out += `<strong>${renderEmphasisAndCode(tok.slice(2, -2))}</strong>`;
        } else if (
            (tok.startsWith('*') && tok.endsWith('*')) ||
            (tok.startsWith('_') && tok.endsWith('_'))
        ) {
            out += `<em>${escapeHtml(tok.slice(1, -1))}</em>`;
        } else {
            out += escapeHtml(tok);
        }
        lastIndex = inlineToken.lastIndex;
    }

    if (lastIndex < text.length) {
        out += escapeHtml(text.slice(lastIndex));
    }
    return out;
}

export function renderInlineMarkdown(text: string): string {
    // Match markdown images ![alt](url) and links [label](url) outside backtick code spans.
    // Split on backtick spans first so `[a](b)` inside inline code is left literal.
    const segments = text.split(/(`[^`\n]+`)/g);
    let out = '';

    for (const seg of segments) {
        if (seg.startsWith('`') && seg.endsWith('`') && seg.length >= 2) {
            out += `<code class="md-inline-code">${escapeHtml(seg.slice(1, -1))}</code>`;
            continue;
        }

        const linkPattern = /(!?)\[([^\]\n]*)\]\(([^\s\)\n]+)(?:[ \t]+"[^"\n]*")?\)/g;
        let lastIndex = 0;
        let match: RegExpExecArray | null;

        while ((match = linkPattern.exec(seg)) !== null) {
            if (match.index > lastIndex) {
                out += renderEmphasisAndCode(seg.slice(lastIndex, match.index));
            }
            const isImage = match[1] === '!';
            const label = match[2];
            const rawUrl = match[3];

            if (isImage) {
                // Never emit auto-loaded <img> tags from untrusted model responses.
                out += `<span class="md-blocked-img">[Image: ${escapeHtml(label || 'blocked external resource')}]</span>`;
            } else {
                const safeUrl = sanitizeLinkUrl(rawUrl);
                if (safeUrl) {
                    out += `<a class="md-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${renderEmphasisAndCode(label)}</a>`;
                } else {
                    out += `<span class="md-unsafe-link" title="Unsafe link blocked">${renderEmphasisAndCode(label)} [Blocked Unsafe Link]</span>`;
                }
            }
            lastIndex = linkPattern.lastIndex;
        }

        if (lastIndex < seg.length) {
            out += renderEmphasisAndCode(seg.slice(lastIndex));
        }
    }

    return out;
}

function renderCodeBlock(rawCode: string, lang: string): string {
    const cleanLang = /^[a-zA-Z0-9_+#.-]{1,32}$/.test(lang.trim()) ? lang.trim() : '';
    const displayLang = cleanLang || 'text';
    const langClass = cleanLang ? ` language-${escapeHtml(cleanLang.toLowerCase())}` : '';

    return `<div class="code-block">
    <div class="code-block-header">
        <span class="code-lang">${escapeHtml(displayLang)}</span>
        <button type="button" class="btn-copy-code" aria-label="Copy code block">Copy Code</button>
    </div>
    <pre class="code-block-pre"><code class="code-block-content${langClass}">${highlightSafeCode(rawCode, displayLang)}</code></pre>
</div>`;
}

function splitTableCells(row: string): string[] {
    let trimmed = row.trim();
    if (trimmed.startsWith('|')) {
        trimmed = trimmed.slice(1);
    }
    if (trimmed.endsWith('|')) {
        trimmed = trimmed.slice(0, -1);
    }
    return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparatorRow(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed.includes('|')) {
        return false;
    }
    const cells = splitTableCells(trimmed);
    return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

export function renderSafeMarkdown(rawText: string): string {
    const normalized = rawText.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const htmlBlocks: string[] = [];

    let i = 0;
    while (i < lines.length) {
        const line = lines[i];

        // Blank line
        if (/^[ \t]*$/.test(line)) {
            i++;
            continue;
        }

        // Fenced code block (``` or ~~~)
        const fenceMatch = line.match(/^[ \t]{0,3}(```|~~~)[ \t]*([^\s`]*)[ \t]*$/);
        if (fenceMatch) {
            const fenceMarker = fenceMatch[1];
            const lang = fenceMatch[2] || '';
            const codeLines: string[] = [];
            i++;
            while (i < lines.length) {
                if (new RegExp(`^[ \\t]{0,3}${fenceMarker}[ \\t]*$`).test(lines[i])) {
                    i++;
                    break;
                }
                codeLines.push(lines[i]);
                i++;
            }
            htmlBlocks.push(renderCodeBlock(codeLines.join('\n'), lang));
            continue;
        }

        // Heading (# .. ######)
        const headingMatch = line.match(/^[ \t]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*$/);
        if (headingMatch) {
            const level = headingMatch[1].length;
            htmlBlocks.push(`<h${level} class="md-h md-h${level}">${renderInlineMarkdown(headingMatch[2])}</h${level}>`);
            i++;
            continue;
        }

        // Horizontal rule
        if (/^[ \t]{0,3}(?:---+|___+|\*\*\*+)[ \t]*$/.test(line)) {
            htmlBlocks.push('<hr class="md-hr">');
            i++;
            continue;
        }

        // Pipe table (header + separator)
        if (line.includes('|') && i + 1 < lines.length && isTableSeparatorRow(lines[i + 1])) {
            const headerCells = splitTableCells(line);
            i += 2;
            const bodyRows: string[][] = [];
            while (i < lines.length && lines[i].includes('|') && !/^[ \t]*$/.test(lines[i])) {
                bodyRows.push(splitTableCells(lines[i]));
                i++;
            }
            const thead = `<thead><tr>${headerCells
                .map((c) => `<th>${renderInlineMarkdown(c)}</th>`)
                .join('')}</tr></thead>`;
            const tbody = `<tbody>${bodyRows
                .map(
                    (row) =>
                        `<tr>${headerCells
                            .map((_, idx) => `<td>${renderInlineMarkdown(row[idx] ?? '')}</td>`)
                            .join('')}</tr>`
                )
                .join('')}</tbody>`;
            htmlBlocks.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
            continue;
        }

        // Blockquote
        if (/^[ \t]{0,3}>/.test(line)) {
            const quoteLines: string[] = [];
            while (i < lines.length && /^[ \t]{0,3}>/.test(lines[i])) {
                quoteLines.push(lines[i].replace(/^[ \t]{0,3}>[ \t]?/, ''));
                i++;
            }
            htmlBlocks.push(
                `<blockquote class="md-quote">${quoteLines.map((q) => renderInlineMarkdown(q)).join('<br>')}</blockquote>`
            );
            continue;
        }

        // Unordered list
        if (/^[ \t]{0,3}[-*+][ \t]+/.test(line)) {
            const items: string[] = [];
            while (i < lines.length && /^[ \t]{0,3}[-*+][ \t]+/.test(lines[i])) {
                items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^[ \t]{0,3}[-*+][ \t]+/, ''))}</li>`);
                i++;
            }
            htmlBlocks.push(`<ul class="md-list">${items.join('')}</ul>`);
            continue;
        }

        // Ordered list
        if (/^[ \t]{0,3}\d+\.[ \t]+/.test(line)) {
            const items: string[] = [];
            while (i < lines.length && /^[ \t]{0,3}\d+\.[ \t]+/.test(lines[i])) {
                items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^[ \t]{0,3}\d+\.[ \t]+/, ''))}</li>`);
                i++;
            }
            htmlBlocks.push(`<ol class="md-list">${items.join('')}</ol>`);
            continue;
        }

        // Paragraph (accumulate until blank line or next block opener)
        const paraLines: string[] = [];
        while (i < lines.length) {
            const cur = lines[i];
            if (
                /^[ \t]*$/.test(cur) ||
                /^[ \t]{0,3}(```|~~~)/.test(cur) ||
                /^[ \t]{0,3}#{1,6}[ \t]+/.test(cur) ||
                /^[ \t]{0,3}>/.test(cur) ||
                /^[ \t]{0,3}[-*+][ \t]+/.test(cur) ||
                /^[ \t]{0,3}\d+\.[ \t]+/.test(cur) ||
                (cur.includes('|') && i + 1 < lines.length && isTableSeparatorRow(lines[i + 1]))
            ) {
                break;
            }
            paraLines.push(cur);
            i++;
        }
        htmlBlocks.push(`<p class="md-p">${paraLines.map((p) => renderInlineMarkdown(p)).join('<br>')}</p>`);
    }

    return `<div class="markdown-body">${htmlBlocks.join('\n')}</div>`;
}
