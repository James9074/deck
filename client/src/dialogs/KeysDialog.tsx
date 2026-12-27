import { MOD, SHORTCUTS } from '../lib/keys.ts';
import { useDeck } from '../lib/store.ts';
import { Dialog } from './Dialog.tsx';

const VIEWER: [string, string][] = [
  ['← →', 'Step'], ['↑ ↓', 'Versions'], ['0', 'Fit'], ['1', 'Actual size'], ['- =', 'Zoom'], ['Shift+arrows', 'Move the picture'], ['c', 'Compare'], ['Enter', 'Show step'], ['+', 'Add to message'],
];
const FIND: [string, string][] = [['↑ ↓', 'Move'], ['Enter', 'Open'], ['Shift+Enter', 'Open beside'], [`${MOD}F`, 'Only this conversation'], [`${MOD}K`, 'Everywhere']];
const SEND: [string, string][] = [['Enter', 'Send'], ['Shift+Enter', 'New line']], SEND_MOD: [string, string][] = [['⌘Enter or Ctrl+Enter', 'Send'], ['Enter', 'New line']];
const MESSAGE: [string, string][] = [['!', 'Run a command'], ['/', 'Commands'], ['@', 'Mention a file']];

/** "g then 0 to 9" keeps its words; the keys themselves are drawn as keys. */
function Keys({ text }: { text: string }) {
  return <>{text.split(/(, or |, | or | then | to | outside terminals)/).map((p, i) => (i % 2 ? <span key={i}>{p}</span> : p ? <kbd key={i}>{p}</kbd> : null))}</>;
}
function Table({ title, rows }: { title: string; rows: readonly [string, string][] }) {
  return (
    <section className="keys-g">
      <h3>{title}</h3>
      <dl>{rows.map(([k, what]) => <div key={`${k} ${what}`}><dt><Keys text={k} /></dt><dd>{what}</dd></div>)}</dl>
    </section>
  );
}

/** Every table, also for Settings. */
export function KeyTables() {
  const enter = useDeck(s => s.prefs.enter);
  return (
    <>
      <Table title="Anywhere" rows={SHORTCUTS} />
      <div className="keys-col">
        <Table title="Message" rows={[...(enter === 'send' ? SEND : SEND_MOD), ...MESSAGE]} />
        <Table title="Image viewer" rows={VIEWER} />
        <Table title="Find" rows={FIND} />
      </div>
    </>
  );
}

export function KeysDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog label="Keys" title="Keys" className="keys" onClose={onClose}>
      <div className="mb scroll" tabIndex={0} data-first>
        <KeyTables />
      </div>
    </Dialog>
  );
}
