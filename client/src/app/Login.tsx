import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api.ts';
import { hasTouch } from '../dialogs/Dialog.tsx';
import { lookIn, refreshMe } from '../lib/deck.ts';
import { keepPlace } from '../lib/signin.ts';
import { useDeck } from '../lib/store.ts';

export function Login() {
  const hub = useDeck(s => s.hub), ways = useDeck(s => s.signIn), refused = useDeck(s => s.refused);
  const gitea = hub && !!ways?.gitea, tokens = !hub || ways?.token !== false;
  const [open, setOpen] = useState(!gitea);
  const [token, setToken] = useState(''), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  useEffect(() => { // signing in with Gitea leaves the installed app
    const look = (): void => { if (document.visibilityState === 'visible') lookIn(); };
    document.addEventListener('visibilitychange', look);
    for (const t of ['focus', 'pageshow', 'online'] as const) addEventListener(t, look);
    return () => { document.removeEventListener('visibilitychange', look); for (const t of ['focus', 'pageshow', 'online'] as const) removeEventListener(t, look); };
  }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr('');
    try { await api.login(token.trim()); await refreshMe(); } catch (x) { setErr(x instanceof ApiError && x.status === 429 ? 'Too many tries. Wait a minute and try again.' : x instanceof ApiError && x.status === 401 ? 'That token isn’t right.' : (x as Error).message); }
    setBusy(false);
  };
  return (
    <div className="login">
      <form className={hub ? 'hub' : undefined} onSubmit={submit}>
        <h1>Deck</h1>
        {refused && <p className="err" role="alert">{refused}</p>}
        {gitea && <button type="button" className="btn pri" onClick={() => { keepPlace(); location.assign('/api/login/gitea'); }}>Sign in with Gitea</button>}
        {gitea && tokens && !open && <button type="button" className="btn" onClick={() => setOpen(true)}>Use an access token</button>}
        {tokens && open && (
          <>
            <label htmlFor="token">Access token</label>
            <input id="token" type="password" autoComplete="current-password" autoFocus={!hasTouch()} value={token} onChange={e => setToken(e.target.value)} />
            {err && <p className="err" role="alert">{err}</p>}
            <button className={`btn${gitea ? '' : ' pri'}`} disabled={!token.trim() || busy}>{busy ? 'Signing in' : 'Sign in'}</button>
            <p className="hint">{hub ? 'The one this hub was set up with.' : <>It is in <code>~/.config/deck/token</code> on the computer Deck runs on.</>}</p>
          </>
        )}
        {!gitea && !tokens && <p className="hint">No way to sign in has been set up on this hub yet.</p>}
      </form>
    </div>
  );
}
