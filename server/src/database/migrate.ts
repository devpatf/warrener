import { loadConfig } from '../config/configuration';
import { runMigrations } from './migrator';

const dir = process.argv[2] === 'down' ? 'down' : 'up';
runMigrations(loadConfig().databaseUrl, dir)
  .then(() => process.exit(0))
  .catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
