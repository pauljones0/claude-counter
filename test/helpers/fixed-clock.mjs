/** Importing this pins Date for the whole test file, so results never depend
 * on when the suite runs. Pass `Date` into vm contexts: they have their own. */
import { mock } from 'node:test';

export const NOW = Date.UTC(2026, 0, 15, 12);
mock.timers.enable({ apis: ['Date'], now: NOW });
