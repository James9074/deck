import './styles/tokens.css';
import './styles/tones.css';
import './styles/base.css';
import './styles/shell.css';
import { createRoot } from 'react-dom/client';
import { App } from './app/App.tsx';
import { boot } from './lib/deck.ts';
import { installPwa, takeLaunch } from './lib/pwa.ts';
import { paint } from './lib/theme.ts';

paint();
takeLaunch();
installPwa();
void boot();
createRoot(document.getElementById('root')!).render(<App />);
