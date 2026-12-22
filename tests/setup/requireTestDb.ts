/**
 * Integration tests skip without `TEST_DATABASE_URL`, which would leave a CI
 * run green with half the suite unrun. Where the database is mandatory, refuse
 * to start instead.
 */
export default function requireTestDb(): void {
  if (process.env.TEST_DATABASE_REQUIRED === 'true' && !process.env.TEST_DATABASE_URL) {
    throw new Error('TEST_DATABASE_REQUIRED is set but TEST_DATABASE_URL is not');
  }
}
