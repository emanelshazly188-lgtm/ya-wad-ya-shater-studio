import zlib from 'node:zlib';

function decodePdfLiteralString(str) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) {
      const next = str[++i];
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === 'b') out += '\b';
      else if (next === 'f') out += '\f';
      else if (next === '(' || next === ')' || next === '\\') out += next;
      else if (/[0-7]/.test(next)) {
        let oct = next;
        while (oct.length < 3 && i + 1 < str.length && /[0-7]/.test(str[i + 1])) {
          oct += str[++i];
        }
        out += String.fromCharCode(parseInt(oct, 8));
      } else {
        out += next;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function extractTextFromStream(content) {
  const chunks = [];
  // Match Tj strings: (text) Tj
  const tjRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  let match;
  while ((match = tjRegex.exec(content)) !== null) {
    const decoded = decodePdfLiteralString(match[1]).trim();
    if (decoded) chunks.push(decoded);
  }
  // Match TJ arrays: [(a) -10 (b)] TJ
  const tjArrayRegex = /\[([^\]]+)\]\s*TJ/g;
  while ((match = tjArrayRegex.exec(content)) !== null) {
    const inner = match[1];
    const parts = [];
    const strRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
    let sm;
    while ((sm = strRegex.exec(inner)) !== null) {
      parts.push(decodePdfLiteralString(sm[1]));
    }
    const joined = parts.join('').trim();
    if (joined) chunks.push(joined);
  }
  return chunks.join(' ');
}

/**
 * Lightweight local text extraction for simple searchable PDFs.
 * Returns empty string for scanned/image PDFs or custom-encoded fonts so the
 * teacher is honestly informed that manual review is required.
 */
export function extractSearchablePdfText(buffer) {
  try {
    const latin = buffer.toString('latin1');
    if (!latin.startsWith('%PDF')) return '';

    const segments = [];
    const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let match;
    while ((match = streamRegex.exec(latin)) !== null) {
      const raw = Buffer.from(match[1], 'latin1');
      let decoded = '';
      try {
        decoded = zlib.inflateSync(raw).toString('latin1');
      } catch {
        decoded = raw.toString('latin1');
      }
      if (decoded.includes('Tj') || decoded.includes('TJ')) {
        const text = extractTextFromStream(decoded);
        if (text) segments.push(text);
      }
    }

    const combined = segments.join('\n').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]+/g, ' ').trim();
    // Require meaningful printable characters
    const printableRatio = combined.length
      ? (combined.replace(/[^\p{L}\p{N}\s.,!?;:\-()/]/gu, '').length / combined.length)
      : 0;
    if (combined.length < 4 || printableRatio < 0.5) return '';
    return combined;
  } catch {
    return '';
  }
}
