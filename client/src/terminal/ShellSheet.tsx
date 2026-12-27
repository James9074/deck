// The shell, pulled up from anywhere over the work area. Hidden at rest. One tab per shell, on any host.

import { useEffect, useState } from 'react';
import { part } from '../ui/Boundary.tsx';
import { closeShellSheet, useSheet } from './shells.ts';

export { closeShellSheet, openShellSheet, toggleShellSheet, useSheet, type OpenShell } from './shells.ts';

const Body = part(() => import('./ShellBody.tsx'), m => m.default, { place: 'over', onClose: closeShellSheet });

export function ShellSheet() {
  const open = useSheet(s => s.open);
  const [used, setUsed] = useState(open);
  useEffect(() => { if (open) setUsed(true); }, [open]);
  return used || open ? <Body /> : null;
}
