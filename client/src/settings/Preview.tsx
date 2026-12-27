// What the sizes look like, drawn with the same classes as the real thing. It keeps its height, so the sliders under it hold still.

import { useDeck } from '../lib/store.ts';
import '../styles/chat.css';

export function Preview() {
  const term = useDeck(s => s.prefs.term);
  return (
    <div className="set-pvw"><div className="set-pv scroll" role="img" aria-label="A message, an answer, code and a terminal line at these sizes" tabIndex={0}>
      <div className="set-pv-a">
        <div className="cx-u"><div className="cx-u-text">The boss fight clips. Is it the mixer?</div></div>
        <div className="md say">
          <p>Yes. Eight voices at full volume pass <code>32,767</code> and wrap around. I’m summing in 32 bits and clamping on the way out.</p>
        </div>
      </div>
      <div className="set-pv-b">
        <div className="md say"><div className="md-code"><pre><code><span className="hljs-keyword">if</span> (s &gt; INT16_MAX) s = INT16_MAX;{'\n'}<span className="hljs-keyword">if</span> (s &lt; INT16_MIN) s = INT16_MIN;</code></pre></div></div>
        <div className="set-term" style={{ fontSize: term }}><b>❯</b> make -C firmware size</div>
      </div>
    </div></div>
  );
}
