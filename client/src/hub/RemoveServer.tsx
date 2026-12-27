import { useState } from 'react';
import { Dialog } from '../dialogs/Dialog.tsx';
import { leave } from '../dialogs/leave.ts';
import { api, ApiError } from '../lib/api.ts';
import { refreshMe } from '../lib/deck.ts';
import { dropPanes } from '../lib/hub.ts';
import { hostOf, isOnline, useDeck } from '../lib/store.ts';
import '../styles/hub.css';

export function RemoveServer({ host, onClose }: { host: string; onClose: () => void }) {
  const h = useDeck(s => hostOf(s, host)), [name] = useState(h?.name ?? host);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const go = async () => {
    setBusy(true); setError('');
    let but = '';
    try { await api.removeNode(host); } catch (e) {
      if (!(e instanceof ApiError) || (e.status !== 507 && e.status !== 404)) { setError((e as Error).message); setBusy(false); return; }
      if (e.status === 507) but = e.message; // it is gone, and may come back with a restart of the hub
    }
    leave(() => { dropPanes(host); void refreshMe(); useDeck.getState().notify({ tone: but ? 'bad' : 'info', text: but || `${name} is no longer on this hub` }); });
  };
  return (
    <Dialog label={`Remove ${name} from the hub`} title="Remove from the hub" className="small rem" onClose={onClose}>
      <div className="mb scroll">
        <h3 className="rem-n">{name}</h3>
        <ul>
          <li>Its tab and its panes close, and {h && isOnline(h) ? 'it is cut off from here at once' : 'it can’t come back with the key it has'}.</li>
          <li>Nothing on the machine ends. Sessions and shells keep running, files stay, and its own page keeps working.</li>
          <li>To have it here again, add it with a new code.</li>
        </ul>
        <p className="fine">The machine goes on asking now and then, and is turned away. To end that, run <code>node ~/.local/share/deck/launcher.mjs leave</code> there.</p>
        {error && <p className="fl-e" role="alert">{error}</p>}
        <div className="mf"><button type="button" className="btn" data-first disabled={busy} onClick={onClose}>Cancel</button><button type="button" className="btn bad" disabled={busy} onClick={() => void go()}>{busy ? 'Removing' : 'Remove'}</button></div>
      </div>
    </Dialog>
  );
}
