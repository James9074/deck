import { openAdd } from '../app/overlays.ts';
import { Icon } from '../ui/Icon.tsx';

/** A hub that no machine has joined yet. */
export const NoServers = () => (
  <main id="none">
    <div>
      <Icon name="host" size={34} />
      <h1>No servers yet</h1>
      <p>Every machine that joins this hub gets a tab here, with its Claude sessions, shells and files. The + adds one: it gives you a code, and one command to run on the machine.</p>
      <button type="button" className="btn pri" onClick={openAdd}><Icon name="plus" />Add a server</button>
    </div>
  </main>
);
