// Declaration for Vite raw text imports of the built widget bundles
// (scripts/build-widgets.mjs writes them to widgets-dist/).
declare module "*.html?raw" {
  const content: string;
  export default content;
}

// Declaration for Vite raw text imports of the step's skill markdown
// (skills/monthly-sales-review/SKILL.md is imported as raw text).
declare module "*.md?raw" {
  const content: string;
  export default content;
}

// Declaration for better-sqlite3 (CJS module used only by auth.generate.ts
// for schema generation; not imported by the Worker).
declare module "better-sqlite3" {
  const Database: new (path: string) => Database.Database;
  namespace Database {
    interface Database {
      prepare(sql: string): Statement;
      exec(sql: string): void;
      close(): void;
    }
    interface Statement {
      bind(...params: unknown[]): Statement;
      run(...params: unknown[]): unknown;
      all<T = unknown>(...params: unknown[]): { results: T[] };
      get<T = unknown>(...params: unknown[]): T | null;
      first<T = unknown>(...params: unknown[]): T | null;
    }
  }
  export default Database;
}
