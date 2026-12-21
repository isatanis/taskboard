export interface RunnerLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export const consoleLogger: RunnerLogger = {
  info: (m) => console.log(`[runner] ${m}`),
  warn: (m) => console.warn(`[runner] ${m}`),
  error: (m) => console.error(`[runner] ${m}`),
};
