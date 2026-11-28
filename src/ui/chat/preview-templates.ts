import { escapeHtml } from '../../utils';

export const PREVIEW_SRCDOC_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; font-src data:; media-src data:; script-src 'none';">`;

const MARKDOWN_PREVIEW_STYLE = 'body{font-family:system-ui,sans-serif;font-size:14px;line-height:1.6;padding:16px 20px;margin:0;color:#222;word-wrap:break-word}pre{background:#f5f5f5;padding:10px;border-radius:4px;overflow-x:auto}code{background:#f0f0f0;padding:1px 4px;border-radius:3px;font-size:0.9em}pre code{background:none;padding:0}img{max-width:100%}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ddd;padding:6px 10px;text-align:left}th{background:#f5f5f5}blockquote{border-left:3px solid #ccc;margin:0;padding-left:12px;color:#555}a{color:#0066cc}';
const CSV_PREVIEW_STYLE = 'body{margin:0;padding:12px;font-family:system-ui,sans-serif;font-size:13px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:5px 10px;text-align:left}th{background:#f5f5f5;font-weight:600}tr:nth-child(even){background:#fafafa}';

export function buildMarkdownPreviewSrcdoc(html: string): string {
  return `${PREVIEW_SRCDOC_CSP}<style>${MARKDOWN_PREVIEW_STYLE}</style>${html}`;
}

export function buildCsvPreviewSrcdoc(rows: string[][]): string {
  const header = rows[0] || [];
  const body = rows.slice(1);
  const th = header.map((c) => `<th>${escapeHtml(c)}</th>`).join('');
  const tr = body.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('');
  return `${PREVIEW_SRCDOC_CSP}<style>${CSV_PREVIEW_STYLE}</style><table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table>`;
}
