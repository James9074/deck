// The hub this page is served by: what it runs, which servers are on it, and the way out.

import { openAdd, openRemove, openSettings } from '../app/overlays.ts';
import { api } from '../lib/api.ts';
import { refreshMe, refreshWaits } from '../lib/deck.ts';
import { when } from '../lib/format.ts';
import { useDeck, type HostEntry } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';
import { Field } from './controls.tsx';
import { stateOf } from './Server.tsx';

export function HubView({ narrow }: { narrow: boolean }) {
  const hosts = useDeck(s => s.hosts), b = useDeck(s => s.build), waits = useDeck(refreshWaits);
  return (
    <>
      {!narrow && <div className="set-h"><h3>Hub</h3></div>}
      <section className="set-s" aria-label="This hub">
        <Field label="Address"><code>{location.origin}</code></Field>
        <Field label="Version" hint="It updates by itself">
          <span className="num">{b ? (b.dev ? 'Development' : `${b.sha.slice(0, 7)}, built ${when(b.builtAt)}`) : 'Not known'}</span>
          {waits && <div className="set-btns"><button type="button" className="btn" onClick={() => location.reload()}>Refresh this page</button></div>}
        </Field>
      </section>
      <section className="set-s" aria-label="Servers">
        <div className="set-sh"><h4>Servers</h4><button type="button" className="btn set-r" onClick={openAdd}><Icon name="plus" size={14} />Add a server</button></div>
        {hosts.length ? hosts.map(h => <Server key={h.id} h={h} />) : <p className="set-off">None has joined yet.</p>}
      </section>
      <section className="set-s" aria-label="Sign-in">
        <div className="set-sh"><h4>Sign-in</h4></div>
        <Field label="This browser" hint="Whoever is signed in here can use every server on this hub"><div className="set-btns"><button type="button" className="btn" onClick={() => void api.logout().then(refreshMe)}>Sign out</button></div></Field>
      </section>
    </>
  );
}

function Server({ h }: { h: HostEntry }) {
  const st = stateOf(h), n = h.node, bad = n?.problem;
  return (
    <div className="set-srv">
      <button type="button" className="set-srv-n" onClick={() => openSettings(`host:${h.id}`)}>
        <span className="set-n ellipsis">{h.name}</span>
        <small className="num"><span className={bad ? 'bad' : ''}>{bad ?? (n && !n.online && n.lastSeen ? `${st.text} since ${when(n.lastSeen)}` : st.text)}</span>{n && <span>Joined {when(n.joinedAt)}</span>}{n?.version && <span>Version {n.version.slice(0, 7)}</span>}</small>
      </button>
      <button type="button" className="btn" aria-label={`Remove ${h.name} from the hub`} onClick={() => openRemove(h.id)}>Remove</button>
    </div>
  );
}
