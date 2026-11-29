import { pool } from "../config/database.js";

let isPatched = false;

export const initQueryLogger = () => {
  if (isPatched) return;

  const originalQuery = pool.query.bind(pool);

  // @ts-ignore
  pool.query = (...args: any[]) => {
    const start = Date.now();
    const query = typeof args[0] === 'string' ? args[0] : args[0].text;
    const params = args[1] || [];

    return originalQuery(...args).then((result) => {
      const duration = Date.now() - start;
      // Background workers poll constantly, so development logs only slow queries
      // unless QUERY_LOG=all. Production keeps its 100 ms threshold.
      const logAll = process.env.QUERY_LOG === 'all';
      const threshold = process.env.NODE_ENV === 'production' ? 100 : 500;
      if (logAll || duration > threshold) {
        console.log(`[QueryLogger] ${duration}ms | ${query.substring(0, 200)}${query.length > 200 ? '...' : ''}`);
      }
      return result;
    }).catch((err) => {
      const duration = Date.now() - start;
      console.error(`[QueryLogger] FAILED ${duration}ms | ${query} | Error: ${err.message}`);
      throw err;
    });
  };

  isPatched = true;
};

// Middleware is now just a pass-through if we patch at startup,
// or we can just call init once in server.ts
export const queryLoggerMiddleware = (req: any, res: any, next: any) => {
  next();
};
