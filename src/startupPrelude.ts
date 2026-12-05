// Side-effect-only first import of `main.ts`. ESM evaluates every import before
// the importing module's own statements, so work that must precede the rest of
// the module graph lives here. Importing StartupProfiler first starts its
// module-evaluation clock before any other plugin module evaluates.
import './core/performance/StartupProfiler';

import { patchSetMaxListenersForElectron } from './utils/electronCompat';

// Must run before any SDK module evaluates; see `patchSetMaxListenersForElectron`.
patchSetMaxListenersForElectron();
