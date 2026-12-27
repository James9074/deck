// A file as a pane: code, a document, a picture, a table, or what is known about anything else.

import { useMemo, useRef, useState } from 'react';
import { PaneEnd } from '../app/PaneEnd.tsx';
import { openOverlay, openShell } from '../app/overlays.ts';
import { FileBody } from '../files/FileBody.tsx';
import { kindOf, parentOf, wrapsByDefault } from '../files/text.ts';
import { useFile } from '../files/useFile.ts';
import { rawUrl } from '../lib/api.ts';
import { useDrag } from '../lib/drag.ts';
import { baseName, bytes, when } from '../lib/format.ts';
import { copyText } from '../lib/markdown.tsx';
import { leavePane } from '../lib/nav.ts';
import { hostOf, isHere, needsCount, useDeck } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';
import { openMenuFor, type MenuItem } from '../ui/Menu.tsx';
import type { PaneProps } from './PaneView.tsx';
import '../styles/files.css';

export default function FilePane({ host, path, leafId, focused, closable }: PaneProps & { host: string; path: string }) {
  const h = useDeck(s => hostOf(s, host)), needs = useDeck(s => needsCount(s, 'all'));
  const { file, loading, error, gone, reload } = useFile(host, path, { watch: true, active: focused });
  const [source, setSource] = useState(false);
  const [wrapped, setWrap] = useState<boolean | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const online = !!h && isHere(h), hostName = h?.name ?? host;
  const name = baseName(path), dir = parentOf(path);
  const kind = file ? kindOf(file) : null, rendered = kind === 'markdown' || kind === 'table', asText = kind === 'code' || (rendered && source);
  const wrap = wrapped ?? wrapsByDefault(path, file?.lang);
  const content = useMemo(() => ({ type: 'file' as const, host, path }), [host, path]);
  const drag = useDrag({ kind: 'pane', content, label: name, from: leafId });
  const home = h?.info?.home;
  const dirShown = home && (dir === home || dir.startsWith(`${home}/`)) ? `~${dir.slice(home.length)}` : dir;

  const items = (): MenuItem[] => [
    ...(asText ? [{ label: 'Wrap lines', checked: wrap, run: () => setWrap(!wrap) }] : []),
    { label: 'Copy path', run: () => void copyText(path) },
    ...(file?.text !== undefined ? [{ label: file.truncated ? 'Copy what is shown' : 'Copy text', run: () => void copyText(file.text!) }] : []),
    { label: 'Open folder', disabled: !online, run: () => openOverlay({ k: 'files', host, path: dir }) },
    { label: 'Shell in folder', disabled: !online, run: () => openShell({ host, cwd: dir }) },
    { label: 'Download', disabled: !online, run: () => { const a = document.createElement('a'); a.href = rawUrl(host, path); a.download = baseName(path); document.body.append(a); a.click(); a.remove(); } },
    { label: 'Reload', disabled: !online, run: reload },
  ];

  return (
    <>
      <header className={`ph${closable ? ' grab' : ''}`} {...(closable ? drag : {})}>
        <button type="button" className="ib backb fp-back" aria-label={needs ? `Back, ${needs} need you` : 'Back'} onClick={leavePane}><Icon name="back" size={18} />{needs > 0 && <span className="num" aria-hidden="true">{needs}</span>}</button>
        <h2><Icon name={kind === 'image' ? 'image' : 'file'} size={15} /><span className="ellipsis" title={path}>{name}</span></h2>
        <div className="sub"><span className="h">{hostName}</span><span title={dir}>{dirShown}</span>{file && <span className="num fp-f">{bytes(file.bytes)}{file.mtime > 0 ? `, changed ${when(file.mtime)}` : ''}</span>}</div>
        <div className="pa">
          {rendered && <button className="fp-src" aria-pressed={source} onClick={() => setSource(!source)}>Source</button>}
          <button className="ib" aria-label="More" title="More" aria-haspopup="menu" onClick={e => openMenuFor(e.currentTarget, items())}><Icon name="more" /></button>
          <PaneEnd leafId={leafId} />
        </div>
      </header>
      {file && error && <p className="fp-bar" role="status">{gone ? 'No longer here' : online ? error : `${hostName} is offline`}{gone && <span>Showing what it was</span>}</p>}
      <div className="fp scroll" ref={scroller} tabIndex={0} data-focus-target role="region" aria-label={`File ${name}`}>
        {file ? <FileBody host={host} file={file} source={source} wrap={wrap} />
          : loading && !error ? <Lines />
          : <div className="fv-empty"><p>{gone ? 'No longer here' : online ? error : `${hostName} is offline`}</p><button className="btn" onClick={reload}>Try again</button></div>}
      </div>
    </>
  );
}

/** Where the text will be. */
export function Lines() {
  return <div className="fv-wait" role="status" aria-label="Loading">{[62, 48, 71, 30, 55, 66, 40, 58].map((w, i) => <i key={i} style={{ width: `${w}%` }} />)}</div>;
}
