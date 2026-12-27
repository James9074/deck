// A file's content, whatever it is. Used by the file pane and the Files overlay.

import { memo, useMemo, useState } from 'react';
import type { FileContent, MediaRef } from '@shared/types.ts';
import { openLightbox } from '../app/overlays.ts';
import { rawUrl } from '../lib/api.ts';
import { baseName, bytes, when } from '../lib/format.ts';
import { Markdown, MarkdownContext, absolute } from '../lib/markdown.tsx';
import { useDeck, hostOf } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';
import '../styles/files.css';
import { fullSrc, pathRef } from '../viewer/src.ts';
import { CodeView } from './CodeView.tsx';
import { kindOf, numberColumns, parentOf, parseTable, separatorOf, wrapsByDefault } from './text.ts';

export interface FileBodyProps {
  host: string;
  file: FileContent;
  source?: boolean; // show a rendered file as its text
  wrap?: boolean;
  onOpen?: (path: string) => void; // a path inside a document
  images?: MediaRef[]; // the pictures around this one, for the viewer
}

export const FileBody = memo(function FileBody({ host, file, source, wrap, onOpen, images }: FileBodyProps) {
  const kind = kindOf(file), name = baseName(file.path);
  const cut = file.truncated || file.kind === 'too-large';
  const note = cut && file.text ? <p className="fv-note">Showing the first part. The file is {bytes(file.bytes)}</p> : null;
  switch (kind) {
    case 'image': return <Picture host={host} file={file} name={name} images={images} />;
    case 'empty': return <p className="fv-empty">This file is empty</p>;
    case 'info': return <Info host={host} file={file} name={name} />;
    case 'markdown': if (!source) return <>{note}<Doc host={host} file={file} onOpen={onOpen} /></>; break;
    case 'table': if (!source) return <>{note}<TableView text={file.text!} path={file.path} name={name} /></>; break;
  }
  return <>{note}<CodeView text={file.text!} lang={file.lang} wrap={wrap ?? wrapsByDefault(file.path, file.lang)} label={name} /></>;
});

function Doc({ host, file, onOpen }: { host: string; file: FileContent; onOpen?: (p: string) => void }) {
  const home = useDeck(s => hostOf(s, host)?.info?.home);
  const place = useMemo(() => ({ openFile: (p: string) => { const path = absolute(p, parentOf(file.path), home); if (onOpen) onOpen(path); else useDeck.getState().open({ type: 'file', host, path }, 'beside'); } }), [host, file.path, home, onOpen]);
  return <MarkdownContext.Provider value={place}><Markdown md={file.text!} breaks={false} className="fv-md" /></MarkdownContext.Provider>;
}

function Picture({ host, file, name, images }: { host: string; file: FileContent; name: string; images?: MediaRef[] }) {
  const media = file.media ?? pathRef(host, file.path, { mime: file.mime, bytes: file.bytes, mtime: file.mtime });
  const key = `${file.path}:${file.mtime}`;
  const [st, set] = useState<{ key: string; s: 'ok' | 'bad'; w?: number; h?: number }>({ key: '', s: 'ok' });
  const [n, again] = useState(0);
  const bad = st.key === key && st.s === 'bad', w = st.key === key ? st.w : media.w, h = st.key === key ? st.h : media.h;
  const src = file.media ? fullSrc(host, media) : `${rawUrl(host, file.path)}&v=${Math.round(file.mtime)}`;
  if (bad) return <div className="fv-empty"><p>Could not read this image</p><button className="btn" onClick={() => { set({ key: '', s: 'ok' }); again(n + 1); }}>Try again</button></div>;
  return (
    <div className="fv-pic">
      <button type="button" onClick={() => { const at = images?.findIndex(m => m.path === file.path) ?? -1; if (at >= 0) openLightbox(host, images!, at); else openLightbox(host, [media], 0); }} aria-label={`Open ${name}`}>
        <img key={n} className={w && h && Math.max(w, h) <= 128 ? 'px' : ''} src={src} alt={name} width={w} height={h} draggable={false} onLoad={e => set({ key, s: 'ok', w: e.currentTarget.naturalWidth || undefined, h: e.currentTarget.naturalHeight || undefined })} onError={() => set({ key, s: 'bad' })} />
      </button>
      <p className="num">{[w && h ? `${w} × ${h}` : '', bytes(file.bytes)].filter(Boolean).join(', ')}</p>
    </div>
  );
}

function Info({ host, file, name }: { host: string; file: FileContent; name: string }) {
  const url = rawUrl(host, file.path);
  return (
    <div className="fv-info">
      <Icon name="file" size={28} />
      <h3 className="ellipsis">{name}</h3>
      <dl className="num"><div><dt>Type</dt><dd>{file.mime || 'Unknown'}</dd></div><div><dt>Size</dt><dd>{bytes(file.bytes)}</dd></div>{file.mtime > 0 && <div><dt>Changed</dt><dd>{when(file.mtime)}</dd></div>}</dl>
      <p>{file.kind === 'too-large' ? 'Too large to show here' : 'Not text, so there is nothing to read here'}</p>
      <a className="btn" href={url} download={baseName(file.path)}>Download</a>
    </div>
  );
}

const STEP = 300;
function TableView({ text, path, name }: { text: string; path: string; name: string }) {
  const t = useMemo(() => parseTable(text, separatorOf(text, path)), [text, path]);
  const nums = useMemo(() => numberColumns(t), [t]);
  const [shown, setShown] = useState(STEP);
  const [head, ...body] = t.rows;
  if (!head) return <p className="fv-empty">This file is empty</p>;
  const cols = Array.from({ length: t.cols }, (_, i) => i), rest = body.length - shown;
  return (
    <div className="fv-table">
      <table className="num" aria-label={name}>
        <thead><tr><th className="n" aria-hidden="true" />{cols.map(c => <th key={c} scope="col" className={nums[c] ? 'r' : undefined}>{head[c] ?? ''}</th>)}</tr></thead>
        <tbody>{body.slice(0, shown).map((r, i) => <tr key={i}><td className="n" aria-hidden="true">{i + 1}</td>{cols.map(c => <td key={c} className={nums[c] ? 'r' : undefined}>{r[c] ?? ''}</td>)}</tr>)}</tbody>
      </table>
      {rest > 0 && <button type="button" className="btn" onClick={() => setShown(n => n + STEP * 4)}>Load more</button>}
      {t.cut && rest <= 0 && <p className="fv-note">Showing the first {body.length.toLocaleString('en-US')} rows</p>}
    </div>
  );
}
