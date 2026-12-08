// Sprint Sniper — entrypoint for the Pump.fun 6H Paper Bot Sprint.
// The grader runs `node /bot/main.ts` with cwd `/`, so this file reads nothing
// by relative path: the strategy is imported as a module, and the SDK shim owns
// the harness wire (stdin/stdout, one JSON line per batch).
//
// Strategy (strategy.ts): buy young pump.fun coins the moment their real SOL
// crosses 1 SOL with a qualifying opening tape, skip creator dumps, stake the
// 0.01 SOL minimum, take profit at +25%, exit after 10 slots. See strategy.ts
// for the full reasoning and the dev-window numbers.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
