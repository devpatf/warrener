// eslint-disable-next-line @typescript-eslint/no-require-imports
export const VERSION: string = process.env.WARRENER_VERSION || (require('../package.json') as { version: string }).version;
